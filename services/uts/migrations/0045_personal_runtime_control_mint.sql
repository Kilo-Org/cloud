SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.is_personal_runtime_control_scope(p_scope text) RETURNS boolean
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT $1 IN (
    'cloud-agent-next:sessions.interrupt',
    'cloud-agent-next:queue.cancel',
    'cloud-agent-next:questions.answer',
    'cloud-agent-next:questions.reject',
    'cloud-agent-next:permissions.answer'
  )
$$;

CREATE OR REPLACE FUNCTION uts.token_lifetimes(p_scopes text[]) RETURNS jsonb
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT to_jsonb(ARRAY(
    SELECT CASE
      WHEN uts.is_personal_runtime_control_scope(item.scope) THEN '60'
      WHEN item.scope = 'user-data-export:exports.dispatch' THEN '300'
      WHEN item.scope = 'user-data-export:exports.download' THEN '300'
      WHEN item.scope = 'git-token-service:github-user-authorizations.disconnect' THEN '300'
      WHEN item.scope = 'pages-dev:tools.use' THEN '300'
      WHEN item.scope = 'kilo-api:mcp.read' THEN '300'
      ELSE '600'
    END
    FROM unnest($1) WITH ORDINALITY AS item(scope, position)
    ORDER BY item.position
  ))
$$;

CREATE OR REPLACE FUNCTION uts.mint_web_session_token(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_scope text,
  p_step_up boolean,
  p_org_id uuid DEFAULT NULL
) RETURNS TABLE (
  outcome text,
  subject_id text,
  web_session_id uuid,
  signed_in_at timestamptz,
  sign_in_methods text[],
  token_ids uuid[],
  token_scopes text[],
  bound_org_id uuid,
  org_role uts.org_role,
  session_deadline timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live uts.browser_sessions%ROWTYPE;
  scope uts.scope := p_scope;
  membership_state uts.membership_status;
  member_role uts.org_role;
  enforcement uts.sso_enforcement;
BEGIN
  PERFORM uts.require_inputs('uts.mint_web_session_token',
    p_environment IS NOT NULL AND p_handle_hash IS NOT NULL AND p_assertion_jkt IS NOT NULL
    AND p_assertion_jti IS NOT NULL AND p_assertion_expires_at IS NOT NULL AND p_scope IS NOT NULL
    AND p_step_up IS NOT NULL);
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT * INTO live FROM uts.live_web_session(p_handle_hash);
  IF NOT FOUND THEN
    outcome := 'invalid_session';
    RETURN NEXT;
    RETURN;
  END IF;
  IF uts.is_personal_runtime_control_scope(p_scope) THEN
    IF p_org_id IS NOT NULL THEN
      outcome := 'org_denied';
      RETURN NEXT;
      RETURN;
    END IF;
    IF 'legacy_session' = ANY (live.handle_amr) OR NOT (
      live.handle_amr::text[] && ARRAY['oauth', 'sso', 'email_link', 'email_code', 'passkey', 'access_code']
    ) THEN
      outcome := 'invalid_session';
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;
  IF p_org_id IS NOT NULL THEN
    SELECT membership.status, membership.role, policy.enforcement
    INTO membership_state, member_role, enforcement
    FROM uts.org_memberships AS membership
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = membership.org_id
    WHERE membership.org_id = p_org_id AND membership.account_id = live.account_id;
  END IF;
  IF uts.org_requirement_met(p_org_id, membership_state, enforcement, live.handle_amr) IS NOT TRUE
    OR NOT uts.role_allows_scopes(ARRAY[scope::text], member_role)
  THEN
    outcome := 'org_denied';
    RETURN NEXT;
    RETURN;
  END IF;
  IF p_step_up AND NOT (
    'passkey' = ANY (live.handle_amr) AND live.handle_auth_time > now() - interval '10 minutes'
  ) THEN
    outcome := 'step_up_required';
    RETURN NEXT;
    RETURN;
  END IF;
  IF live.last_seen_at < now() - interval '5 minutes' THEN
    UPDATE uts.browser_sessions AS session
    SET last_seen_at = now(), idle_expires_at = least(session.expires_at, now() + interval '14 days')
    WHERE session.id = live.id AND session.last_seen_at < now() - interval '5 minutes'
      AND session.handle_hash = p_handle_hash AND session.status = 'active'
    RETURNING least(session.idle_expires_at, session.expires_at) INTO session_deadline;
    IF NOT FOUND THEN
      SELECT * INTO live FROM uts.live_web_session(p_handle_hash);
      IF NOT FOUND THEN
        outcome := 'invalid_session';
        RETURN NEXT;
        RETURN;
      END IF;
    END IF;
  END IF;
  session_deadline := coalesce(session_deadline, least(live.idle_expires_at, live.expires_at));
  token_ids := ARRAY[gen_random_uuid()];
  token_scopes := ARRAY[scope::text];
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL, live.account_id,
    jsonb_build_object(
      'grantType', 'browser_session',
      'clientId', 'kilo-web',
      'clientKind', 'confidential_web',
      'sessionId', live.id,
      'handleRef', uts.credential_reference(p_handle_hash),
      'tokenRefs', to_jsonb(token_ids::text[]),
      'scopes', to_jsonb(token_scopes),
      'audiences', to_jsonb(uts.scope_audiences(token_scopes)),
      'tokenLifetimeSeconds', uts.token_lifetimes(token_scopes),
      'tokenLifetimeCapSeconds', uts.browser_token_lifetimes(token_scopes, session_deadline),
      'org', p_org_id
    )
  );
  outcome := 'issued';
  subject_id := live.account_id;
  web_session_id := live.id;
  signed_in_at := live.handle_auth_time;
  sign_in_methods := live.handle_amr::text[];
  bound_org_id := p_org_id;
  org_role := member_role;
  RETURN NEXT;
END
$$;
