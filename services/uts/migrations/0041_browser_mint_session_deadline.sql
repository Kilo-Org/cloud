SET LOCAL ROLE uts_owner;

-- A pre-sign bound, not a claim receipt: older issuers still sign the scope lifetime.
CREATE FUNCTION uts.browser_token_lifetimes(p_scopes text[], p_deadline timestamptz) RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT to_jsonb(ARRAY(
    SELECT least(
      item.lifetime::integer,
      greatest(0, floor(extract(epoch FROM $2)) - floor(extract(epoch FROM now())))
    )::text
    FROM jsonb_array_elements_text(uts.token_lifetimes($1)) WITH ORDINALITY AS item(lifetime, position)
    ORDER BY item.position
  ))
$$;

-- Keep the audit lifetime on the same PostgreSQL transaction clock as the returned mint time.
CREATE OR REPLACE FUNCTION uts.exchange_web_code(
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
  p_resources text[]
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
    UPDATE uts.authorization_codes AS stored
    SET status = 'consumed', consumed_at = now(), grant_id = live.id
    WHERE stored.code_hash = p_code_hash;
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
    UPDATE uts.browser_sessions AS session
    SET handle_hash = p_handle_hash,
      handle_issued_at = now(),
      handle_auth_time = greatest(code.auth_time, stepped_up_at),
      handle_amr = methods,
      last_seen_at = now(),
      idle_expires_at = least(session.expires_at, now() + interval '14 days')
    WHERE session.id = live.id
    RETURNING * INTO live;
  END IF;

  token_ids := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, cardinality(chosen.scopes)));
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.token.issued', 6003, 1, 'success', NULL, code.account_id,
    jsonb_build_object(
      'grantType', 'authorization_code',
      'clientId', uts.audit_client_id(code.client_id),
      'clientKind', 'confidential_web',
      'sessionId', live.id,
      'rotation', CASE WHEN retry THEN 'code_retry' ELSE 'session_handle' END,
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

CREATE OR REPLACE FUNCTION uts.bridge_legacy_session(
  p_environment text,
  p_account_id text,
  p_auth_time timestamptz,
  p_sso_connection text,
  p_sso_organization text,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_subject_jkt bytea,
  p_subject_jti text,
  p_subject_expires_at timestamptz,
  p_handle_hash bytea,
  p_scopes text[]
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
  token_scopes text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  account_state uts.account_status;
  methods uts.auth_method[];
  legacy_time timestamptz := least(p_auth_time, now());
  created uts.browser_sessions%ROWTYPE;
BEGIN
  PERFORM uts.require_inputs('uts.bridge_legacy_session',
    p_environment IS NOT NULL AND p_account_id IS NOT NULL AND p_auth_time IS NOT NULL
    AND p_assertion_jkt IS NOT NULL AND p_assertion_jti IS NOT NULL
    AND p_assertion_expires_at IS NOT NULL AND p_subject_jkt IS NOT NULL AND p_subject_jti IS NOT NULL
    AND p_subject_expires_at IS NOT NULL AND p_handle_hash IS NOT NULL AND p_scopes IS NOT NULL
    AND (p_sso_organization IS NULL OR p_sso_connection IS NOT NULL));
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT uts.accept_client_assertion(p_subject_jkt, p_subject_jti, p_subject_expires_at) THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT account.status INTO account_state FROM uts.accounts AS account WHERE account.id = p_account_id;
  IF account_state IS DISTINCT FROM 'active'
    OR uts.subject_revoked_since(p_account_id, legacy_time)
  THEN
    outcome := 'invalid_grant';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT uts.is_scope_set(p_scopes) OR NOT uts.role_allows_scopes(p_scopes, NULL)
    OR uts.scopes_need_step_up(p_scopes)
  THEN
    outcome := 'invalid_scope';
    RETURN NEXT;
    RETURN;
  END IF;
  methods := CASE
    WHEN p_sso_connection IS NULL THEN ARRAY['legacy_session']::uts.auth_method[]
    ELSE ARRAY['legacy_session', 'sso']::uts.auth_method[]
  END;
  -- The BFF calls from its own servers, so the request's address is not the browser's: the row
  -- keeps no network.
  INSERT INTO uts.browser_sessions (
    account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, handle_hash,
    handle_issued_at, handle_auth_time, handle_amr, sso_connection_id, sso_organization_id
  ) VALUES (
    p_account_id, NULL, legacy_time, methods, now() + interval '14 days', now() + interval '30 days',
    p_handle_hash, now(), legacy_time, methods, p_sso_connection, p_sso_organization
  ) RETURNING * INTO created;

  token_ids := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, cardinality(p_scopes)));
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.session.created', 3002, 1, 'success', NULL, p_account_id,
    jsonb_build_object(
      'method', 'legacy_session',
      'sessionKind', 'browser',
      'sessionId', created.id,
      'clientId', 'kilo-web',
      'ssoVerified', p_sso_connection IS NOT NULL,
      'handleRef', uts.credential_reference(p_handle_hash),
      'tokenRefs', to_jsonb(token_ids::text[]),
      'scopes', to_jsonb(p_scopes),
      'audiences', to_jsonb(uts.scope_audiences(p_scopes)),
      'tokenLifetimeSeconds', uts.token_lifetimes(p_scopes),
      'tokenLifetimeCapSeconds', uts.browser_token_lifetimes(p_scopes, least(created.idle_expires_at, created.expires_at))
    )
  );
  outcome := 'issued';
  subject_id := p_account_id;
  web_session_id := created.id;
  signed_in_at := created.handle_auth_time;
  sign_in_methods := created.handle_amr::text[];
  sso_connection := created.sso_connection_id;
  sso_organization := created.sso_organization_id;
  handle_issued := created.handle_issued_at;
  idle_end := least(created.idle_expires_at, created.expires_at);
  session_end := created.expires_at;
  token_scopes := p_scopes;
  RETURN NEXT;
END
$$;

-- The new OUT column changes the return type, which PostgreSQL cannot replace in place.
DROP FUNCTION uts.mint_web_session_token(text, bytea, bytea, text, timestamptz, text, boolean, uuid);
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

GRANT EXECUTE ON FUNCTION
  uts.mint_web_session_token(text, bytea, bytea, text, timestamptz, text, boolean, uuid)
TO uts_app;
