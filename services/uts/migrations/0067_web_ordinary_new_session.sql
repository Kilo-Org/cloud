SET LOCAL ROLE uts_owner;

-- An ordinary Web authorization never rotates the issuer browser session it approved: the
-- exchange inserts a new session with the new handle and leaves the approved row untouched, so a
-- failed Web publication cannot retire a live session another tab holds. Only an explicit reauth
-- recovery request reuses and rotates its session.
DROP FUNCTION uts.exchange_web_code(
  text, bytea, text, text, text, bytea, text, timestamptz, bytea, text[], text[]
);

CREATE FUNCTION uts.exchange_web_code(
  p_environment text,
  p_code_hash bytea,
  p_client_id text,
  p_redirect_uri text,
  p_code_challenge text,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_handle_hash bytea,
  p_scopes text[],
  p_resources text[],
  p_reuse_session boolean DEFAULT false
) RETURNS TABLE (
  outcome text,
  subject_id text,
  web_session_id uuid,
  signed_in_at timestamptz,
  sign_in_methods text[],
  sso_connection text,
  sso_organization text,
  handle_issued timestamptz,
  idle_end timestamptz,
  session_end timestamptz,
  token_ids uuid[],
  token_scopes text[],
  bound_org_id uuid,
  org_role uts.org_role
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  code uts.authorization_codes%ROWTYPE;
  live uts.browser_sessions%ROWTYPE;
  chosen record;
  retry boolean;
  account_state uts.account_status;
  membership_state uts.membership_status;
  member_role uts.org_role;
  enforcement uts.sso_enforcement;
  stepped_up_at timestamptz;
  methods uts.auth_method[];
BEGIN
  PERFORM uts.require_inputs('uts.exchange_web_code',
    p_environment IS NOT NULL AND p_code_hash IS NOT NULL AND p_client_id IS NOT NULL
    AND p_redirect_uri IS NOT NULL AND p_code_challenge IS NOT NULL
    AND p_assertion_jkt IS NOT NULL AND p_assertion_jti IS NOT NULL
    AND p_assertion_expires_at IS NOT NULL AND p_handle_hash IS NOT NULL);
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO code FROM uts.authorization_codes AS stored WHERE stored.code_hash = p_code_hash
  FOR UPDATE;
  IF NOT FOUND
    OR code.expires_at <= now()
    OR code.client_id IS DISTINCT FROM p_client_id
    OR code.client_kind IS DISTINCT FROM 'first_party'
    OR code.dpop_jkt IS NOT NULL
    OR code.browser_session_id IS NULL
    OR code.redirect_uri IS DISTINCT FROM p_redirect_uri
    OR code.code_challenge IS DISTINCT FROM p_code_challenge
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  retry := code.status = 'consumed';

  SELECT * INTO chosen FROM uts.select_token_scopes(code.scopes, p_scopes, p_resources);
  IF chosen.outcome <> 'ok' THEN
    outcome := chosen.outcome;
    RETURN NEXT;
    RETURN;
  END IF;
  IF uts.scopes_need_step_up(chosen.scopes) THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT account.status INTO account_state FROM uts.accounts AS account WHERE account.id = code.account_id;
  IF code.org_id IS NOT NULL THEN
    SELECT membership.status, membership.role, policy.enforcement
    INTO membership_state, member_role, enforcement
    FROM uts.org_memberships AS membership
    LEFT JOIN uts.org_sso_policies AS policy ON policy.org_id = membership.org_id
    WHERE membership.org_id = code.org_id AND membership.account_id = code.account_id;
  END IF;
  IF account_state IS DISTINCT FROM 'active'
    OR uts.org_requirement_met(code.org_id, membership_state, enforcement, code.amr) IS NOT TRUE
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT uts.role_allows_scopes(chosen.scopes, member_role) THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT * INTO live FROM uts.browser_sessions AS session
  WHERE session.id = code.browser_session_id AND session.account_id = code.account_id
  FOR UPDATE;
  IF NOT FOUND
    OR live.status <> 'active'
    OR live.idle_expires_at <= now()
    OR live.expires_at <= now()
    OR uts.subject_revoked_since(live.account_id, live.created_at)
    OR (retry AND live.handle_hash IS DISTINCT FROM p_handle_hash)
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT retry THEN
    SELECT max(step.completed_at) INTO stepped_up_at
    FROM uts.step_ups AS step
    WHERE step.account_id = code.account_id
      AND step.browser_session_id = live.id
      AND step.completed_at > code.auth_time
      AND step.completed_at <= code.created_at;
    methods := CASE
      WHEN stepped_up_at IS NULL OR 'passkey' = ANY (code.amr) THEN code.amr
      ELSE code.amr || 'passkey'::uts.auth_method
    END;
    IF p_reuse_session THEN
      UPDATE uts.browser_sessions AS session
      SET handle_hash = p_handle_hash,
        handle_issued_at = now(),
        handle_auth_time = greatest(code.auth_time, stepped_up_at),
        handle_amr = methods,
        last_seen_at = now(),
        idle_expires_at = least(session.expires_at, now() + interval '14 days')
      WHERE session.id = live.id
      RETURNING * INTO live;
      UPDATE uts.authorization_codes AS stored
      SET status = 'consumed', consumed_at = now(), grant_id = live.id
      WHERE stored.code_hash = p_code_hash;
    ELSE
      INSERT INTO uts.browser_sessions (
        account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, handle_hash,
        handle_issued_at, handle_auth_time, handle_amr, sso_connection_id, sso_organization_id
      ) VALUES (
        live.account_id, NULL, code.auth_time, code.amr,
        least(live.expires_at, now() + interval '14 days'), live.expires_at,
        p_handle_hash, now(), greatest(code.auth_time, stepped_up_at), methods,
        live.sso_connection_id, live.sso_organization_id
      ) RETURNING * INTO live;
      UPDATE uts.authorization_codes AS stored
      SET status = 'consumed', consumed_at = now(), grant_id = live.id,
        browser_session_id = live.id
      WHERE stored.code_hash = p_code_hash;
    END IF;
  END IF;

  token_ids := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, cardinality(chosen.scopes)));
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL, code.account_id,
    jsonb_build_object(
      'grantType', 'authorization_code',
      'clientId', uts.audit_client_id(code.client_id),
      'clientKind', 'confidential_web',
      'sessionId', live.id,
      'rotation', CASE
        WHEN retry THEN 'code_retry'
        WHEN p_reuse_session THEN 'session_handle'
        ELSE 'new_session'
      END,
      'codeRef', uts.credential_reference(p_code_hash),
      'handleRef', uts.credential_reference(p_handle_hash),
      'tokenRefs', to_jsonb(token_ids::text[]),
      'scopes', to_jsonb(chosen.scopes),
      'audiences', to_jsonb(uts.scope_audiences(chosen.scopes)),
      'tokenLifetimeSeconds', uts.token_lifetimes(chosen.scopes),
      'tokenLifetimeCapSeconds', uts.browser_token_lifetimes(chosen.scopes, least(live.idle_expires_at, live.expires_at)),
      'org', code.org_id
    )
  );
  outcome := 'issued';
  subject_id := code.account_id;
  web_session_id := live.id;
  signed_in_at := live.handle_auth_time;
  sign_in_methods := live.handle_amr::text[];
  sso_connection := live.sso_connection_id;
  sso_organization := live.sso_organization_id;
  handle_issued := live.handle_issued_at;
  idle_end := least(live.idle_expires_at, live.expires_at);
  session_end := live.expires_at;
  token_scopes := chosen.scopes;
  bound_org_id := code.org_id;
  org_role := member_role;
  RETURN NEXT;
END
$$;

GRANT EXECUTE ON FUNCTION uts.exchange_web_code(
  text, bytea, text, text, text, bytea, text, timestamptz, bytea, text[], text[], boolean
) TO uts_app;

CREATE OR REPLACE FUNCTION uts.exchange_web_recovery_code(
  p_environment text,
  p_code_hash bytea,
  p_client_id text,
  p_redirect_uri text,
  p_code_challenge text,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_handle_hash bytea,
  p_scopes text[],
  p_resources text[],
  p_subject text,
  p_fresh_after timestamptz
) RETURNS TABLE (
  outcome text,
  subject_id text,
  web_session_id uuid,
  signed_in_at timestamptz,
  sign_in_methods text[],
  sso_connection text,
  sso_organization text,
  handle_issued timestamptz,
  idle_end timestamptz,
  session_end timestamptz,
  token_ids uuid[],
  token_scopes text[],
  bound_org_id uuid,
  org_role uts.org_role
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  code_session_id uuid;
BEGIN
  SELECT code.browser_session_id INTO code_session_id
  FROM uts.authorization_codes AS code
  WHERE code.code_hash = p_code_hash
    AND code.client_id = 'kilo-web' AND p_client_id = 'kilo-web'
    AND code.code_challenge = p_code_challenge
    AND code.account_id = p_subject
    AND code.auth_time > p_fresh_after
    AND code.org_id IS NULL
    AND code.scopes = ARRAY['uts:browser-session.read']::text[]
    AND code.expires_at > now()
  FOR UPDATE;
  IF NOT FOUND THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM 1 FROM uts.browser_sessions AS session
  WHERE session.id = code_session_id
    AND session.account_id = p_subject
    AND session.token_hash IS NOT NULL
    AND session.auth_time > p_fresh_after
  FOR UPDATE;
  IF NOT FOUND THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;

  RETURN QUERY SELECT * FROM uts.exchange_web_code(
    p_environment, p_code_hash, p_client_id, p_redirect_uri, p_code_challenge,
    p_assertion_jkt, p_assertion_jti, p_assertion_expires_at, p_handle_hash, p_scopes, p_resources,
    true
  );
END
$$;
