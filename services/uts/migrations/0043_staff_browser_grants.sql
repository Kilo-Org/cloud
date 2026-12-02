SET LOCAL ROLE uts_owner;

ALTER TABLE uts.step_ups
  ADD COLUMN staff_handle_hash uts.sha256,
  ADD COLUMN staff_web_generation uuid,
  ADD COLUMN staff_sso_connection text,
  ADD COLUMN staff_sso_organization text,
  ADD CONSTRAINT step_ups_staff_binding CHECK (
    CASE WHEN purpose = 'admin' THEN
      num_nonnulls(staff_handle_hash, staff_web_generation, staff_sso_connection, staff_sso_organization) = 4
    ELSE
      num_nonnulls(staff_handle_hash, staff_web_generation, staff_sso_connection, staff_sso_organization) = 0
    END
  );

CREATE FUNCTION uts.staff_sso_matches(p_org uuid, p_connection text, p_organization text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM uts.sso_connections AS c
    WHERE c.org_id = p_org AND c.status = 'active'
      AND c.workos_connection_id = p_connection AND c.workos_organization_id = p_organization)
$$;

REVOKE ALL ON FUNCTION uts.staff_sso_matches(uuid, text, text) FROM PUBLIC;

CREATE FUNCTION uts.start_staff_sign_in_flow(
  p_state_hash bytea, p_binder_hash bytea, p_return_to text,
  p_company_org_id uuid, p_company_connection text, p_company_organization text
) RETURNS TABLE (outcome text, workos_connection_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  connection_id uuid;
BEGIN
  SELECT c.id INTO connection_id FROM uts.sso_connections AS c
  WHERE c.org_id = p_company_org_id AND c.status = 'active'
    AND c.workos_connection_id = p_company_connection
    AND c.workos_organization_id = p_company_organization
  FOR SHARE;
  IF NOT FOUND THEN
    outcome := 'no_sso_connection'; RETURN NEXT; RETURN;
  END IF;
  INSERT INTO uts.sign_in_flows (state_hash, provider, binder_hash, intent, sso_connection_id,
    return_to, expires_at)
  VALUES (p_state_hash, 'workos', p_binder_hash, 'sign_in', connection_id,
    p_return_to, now() + interval '10 minutes');
  outcome := 'started';
  workos_connection_id := p_company_connection;
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.exchange_web_staff_recovery_code(
  p_environment text, p_code_hash bytea, p_client_id text, p_redirect_uri text,
  p_code_challenge text, p_assertion_jkt bytea, p_assertion_jti text,
  p_assertion_expires_at timestamptz, p_handle_hash bytea, p_scopes text[], p_resources text[],
  p_subject text, p_fresh_after timestamptz,
  p_company_org_id uuid, p_company_connection text, p_company_organization text
) RETURNS TABLE (outcome text, subject_id text, web_session_id uuid, signed_in_at timestamptz,
  sign_in_methods text[], sso_connection text, sso_organization text, handle_issued timestamptz,
  idle_end timestamptz, session_end timestamptz, token_ids uuid[], token_scopes text[],
  bound_org_id uuid, org_role uts.org_role)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  code_session_id uuid;
  live uts.browser_sessions%ROWTYPE;
BEGIN
  SELECT code.browser_session_id INTO code_session_id FROM uts.authorization_codes AS code
  WHERE code.code_hash = p_code_hash AND code.client_id = 'kilo-web' AND p_client_id = 'kilo-web'
    AND code.code_challenge = p_code_challenge AND code.account_id = p_subject
    AND 'sso' = ANY(code.amr) AND NOT ('legacy_session' = ANY(code.amr))
  FOR UPDATE;
  SELECT s.* INTO live FROM uts.browser_sessions AS s WHERE s.id = code_session_id FOR UPDATE;
  IF NOT FOUND OR 'sso' <> ALL(live.amr) OR 'legacy_session' = ANY(live.amr)
    OR live.sso_connection_id IS DISTINCT FROM p_company_connection
    OR live.sso_organization_id IS DISTINCT FROM p_company_organization
  THEN
    outcome := 'invalid_grant'; RETURN NEXT; RETURN;
  END IF;
  PERFORM 1 FROM uts.sso_connections AS c
  WHERE c.org_id = p_company_org_id AND c.status = 'active'
    AND c.workos_connection_id = p_company_connection
    AND c.workos_organization_id = p_company_organization
  FOR SHARE;
  IF NOT FOUND THEN
    outcome := 'invalid_grant'; RETURN NEXT; RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.exchange_web_recovery_code(
    p_environment, p_code_hash, p_client_id, p_redirect_uri, p_code_challenge,
    p_assertion_jkt, p_assertion_jti, p_assertion_expires_at, p_handle_hash,
    p_scopes, p_resources, p_subject, p_fresh_after
  );
END
$$;

REVOKE ALL ON FUNCTION
  uts.start_staff_sign_in_flow(bytea, bytea, text, uuid, text, text),
  uts.exchange_web_staff_recovery_code(text, bytea, text, text, text, bytea, text, timestamptz,
    bytea, text[], text[], text, timestamptz, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.start_staff_sign_in_flow(bytea, bytea, text, uuid, text, text),
  uts.exchange_web_staff_recovery_code(text, bytea, text, text, text, bytea, text, timestamptz,
    bytea, text[], text[], text, timestamptz, uuid, text, text) TO uts_app;

CREATE FUNCTION uts.create_staff_webauthn_challenge(
  p_challenge_hash bytea, p_rp_id text, p_session_token_hash bytea,
  p_handle_hash bytea, p_continuation_exp timestamptz
) RETURNS TABLE (outcome text, account_email text, user_handle bytea,
  credential_ids bytea[], credential_transports text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_continuation_exp IS NULL OR p_continuation_exp <= clock_timestamp() OR NOT EXISTS (
    SELECT 1 FROM uts.live_browser_session(p_session_token_hash) AS issuer
    JOIN uts.live_web_session(p_handle_hash) AS web ON web.id = issuer.id
  ) THEN
    outcome := 'no_session'; RETURN NEXT; RETURN;
  END IF;
  RETURN QUERY SELECT * FROM uts.create_webauthn_challenge('step_up', p_challenge_hash,
    p_rp_id, p_session_token_hash, NULL);
END
$$;

CREATE FUNCTION uts.complete_staff_passkey_step_up(
  p_environment text, p_challenge_hash bytea, p_session_token_hash bytea, p_passkey_id uuid,
  p_previous_count bigint, p_new_count bigint, p_backed_up boolean,
  p_company_org_id uuid, p_company_connection text, p_company_organization text, p_client_ip inet,
  p_handle_hash bytea, p_web_generation uuid, p_continuation_exp timestamptz
) RETURNS TABLE (outcome text, step_up_id uuid, step_up_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  located record;
  live uts.browser_sessions%ROWTYPE;
  checked_at timestamptz;
BEGIN
  SELECT * INTO located FROM uts.live_browser_session(p_session_token_hash);
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no_session'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  PERFORM 1 FROM uts.accounts AS a WHERE a.id = located.account_id FOR NO KEY UPDATE;
  SELECT s.* INTO live FROM uts.browser_sessions AS s WHERE s.id = located.id FOR NO KEY UPDATE;
  checked_at := clock_timestamp();
  IF NOT EXISTS (SELECT 1 FROM uts.live_browser_session(p_session_token_hash) AS s
    WHERE s.id = live.id AND s.account_id = live.account_id)
    OR live.idle_expires_at <= checked_at OR live.expires_at <= checked_at
    OR 'sso' <> ALL(live.amr) OR 'legacy_session' = ANY(live.amr)
    OR p_client_ip IS NULL OR p_handle_hash IS NULL OR p_web_generation IS NULL
    OR live.handle_hash IS DISTINCT FROM p_handle_hash
    OR p_continuation_exp IS NULL OR p_continuation_exp <= checked_at
    OR 'legacy_session' = ANY(live.handle_amr)
    OR live.sso_connection_id IS DISTINCT FROM p_company_connection
    OR live.sso_organization_id IS DISTINCT FROM p_company_organization
    OR NOT uts.staff_sso_matches(p_company_org_id, p_company_connection, p_company_organization)
    OR live.auth_time <= checked_at - interval '12 hours' OR live.auth_time > checked_at
  THEN
    RETURN QUERY SELECT 'no_session'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE uts.webauthn_challenges AS c SET status = 'consumed', consumed_at = checked_at
  WHERE c.challenge_hash = p_challenge_hash AND c.ceremony = 'step_up'
    AND c.status = 'issued' AND c.expires_at > checked_at AND c.browser_session_id = live.id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'challenge_used'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  IF uts.use_passkey(p_passkey_id, live.account_id, p_previous_count, p_new_count, p_backed_up) IS NULL THEN
    RETURN QUERY SELECT 'counter_conflict'::text, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;
  step_up_expires_at := least(checked_at + interval '5 minutes', live.auth_time + interval '12 hours',
    live.expires_at, live.idle_expires_at);
  INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
    completed_at, expires_at, sso_auth_time, client_ip, staff_handle_hash, staff_web_generation,
    staff_sso_connection, staff_sso_organization)
  VALUES (live.account_id, live.id, 'admin', p_passkey_id, checked_at, step_up_expires_at,
    live.auth_time, p_client_ip, p_handle_hash, p_web_generation, live.sso_connection_id,
    live.sso_organization_id)
  RETURNING id INTO step_up_id;
  PERFORM uts.write_audit_event(p_environment, 'ai.kilo.uts.step_up.completed', 3002, 99,
    'success', NULL, live.account_id, jsonb_build_object('stepUpId', step_up_id, 'purpose', 'admin',
    'passkeyId', p_passkey_id, 'sessionId', live.id));
  outcome := 'completed';
  RETURN NEXT;
END
$$;

CREATE FUNCTION uts.issue_web_staff_grant(
  p_environment text, p_handle_hash bytea, p_assertion_jkt bytea, p_assertion_jti text,
  p_assertion_expires_at timestamptz, p_company_org_id uuid,
  p_company_connection text, p_company_organization text, p_client_ip inet, p_web_generation uuid
) RETURNS TABLE (outcome text, subject_id text, web_session_id uuid, grant_id uuid, grant_end timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  located uts.browser_sessions%ROWTYPE;
  live uts.browser_sessions%ROWTYPE;
  proof uts.step_ups%ROWTYPE;
  checked_at timestamptz;
BEGIN
  PERFORM uts.require_inputs('uts.issue_web_staff_grant', num_nulls(p_environment, p_handle_hash,
    p_assertion_jkt, p_assertion_jti, p_assertion_expires_at, p_company_org_id,
    p_company_connection, p_company_organization, p_client_ip, p_web_generation) = 0);
  IF NOT uts.accept_client_assertion(p_assertion_jkt, p_assertion_jti, p_assertion_expires_at) THEN
    outcome := 'assertion_replay'; RETURN NEXT; RETURN;
  END IF;
  SELECT * INTO located FROM uts.live_web_session(p_handle_hash);
  IF FOUND THEN
    PERFORM 1 FROM uts.accounts AS a WHERE a.id = located.account_id FOR NO KEY UPDATE;
    PERFORM 1 FROM uts.browser_sessions AS s WHERE s.id = located.id FOR NO KEY UPDATE;
    SELECT * INTO live FROM uts.live_web_session(p_handle_hash) AS s
    WHERE s.id = located.id AND s.account_id = located.account_id;
  END IF;
  checked_at := clock_timestamp();
  IF live.id IS NULL OR live.expires_at <= checked_at OR live.idle_expires_at <= checked_at THEN
    outcome := 'invalid_session'; RETURN NEXT; RETURN;
  END IF;
  IF 'sso' <> ALL(live.amr) OR 'legacy_session' = ANY(live.amr)
    OR 'legacy_session' = ANY(live.handle_amr)
    OR live.sso_connection_id IS DISTINCT FROM p_company_connection
    OR live.sso_organization_id IS DISTINCT FROM p_company_organization
    OR NOT uts.staff_sso_matches(p_company_org_id, p_company_connection, p_company_organization)
    OR live.auth_time <= checked_at - interval '12 hours' OR live.auth_time > checked_at
  THEN
    outcome := 'staff_sign_in_required';
    RETURN NEXT; RETURN;
  END IF;
  outcome := 'staff_proof_required';
  SELECT step.* INTO proof FROM uts.step_ups AS step
  WHERE step.browser_session_id = live.id AND step.account_id = live.account_id
    AND step.purpose = 'admin' AND step.sso_auth_time = live.auth_time
    AND step.staff_handle_hash = live.handle_hash
    AND step.staff_web_generation = p_web_generation
    AND step.staff_sso_connection = live.sso_connection_id
    AND step.staff_sso_organization = live.sso_organization_id
    AND step.client_ip = p_client_ip AND step.expires_at > checked_at
    AND step.completed_at >= live.auth_time AND step.completed_at <= checked_at
  ORDER BY step.completed_at DESC, step.id LIMIT 1;
  IF NOT FOUND THEN RETURN NEXT; RETURN; END IF;
  PERFORM 1 FROM uts.passkey_credentials AS key
  WHERE key.id = proof.passkey_credential_id AND key.account_id = live.account_id FOR KEY SHARE;
  IF NOT FOUND THEN RETURN NEXT; RETURN; END IF;
  SELECT step.id, step.expires_at INTO grant_id, grant_end FROM uts.step_ups AS step
  WHERE step.id = proof.id AND step.expires_at > clock_timestamp() FOR KEY SHARE;
  IF NOT FOUND THEN RETURN NEXT; RETURN; END IF;
  outcome := 'issued';
  subject_id := live.account_id;
  web_session_id := live.id;
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION
  uts.create_staff_webauthn_challenge(bytea, text, bytea, bytea, timestamptz),
  uts.complete_staff_passkey_step_up(text, bytea, bytea, uuid, bigint, bigint, boolean, uuid, text, text, inet, bytea, uuid, timestamptz),
  uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, uuid, text, text, inet, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.create_staff_webauthn_challenge(bytea, text, bytea, bytea, timestamptz),
  uts.complete_staff_passkey_step_up(text, bytea, bytea, uuid, bigint, bigint, boolean, uuid, text, text, inet, bytea, uuid, timestamptz),
  uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, uuid, text, text, inet, uuid) TO uts_app;

CREATE OR REPLACE FUNCTION uts.browser_token_lifetimes(p_scopes text[], p_deadline timestamptz) RETURNS jsonb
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

-- A staff-only proof must not advance ordinary browser sign-in freshness.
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
      AND step.purpose <> 'admin'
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
