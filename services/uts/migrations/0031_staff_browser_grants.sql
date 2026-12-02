SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.complete_staff_passkey_step_up(
  p_environment text, p_challenge_hash bytea, p_session_token_hash bytea, p_passkey_id uuid,
  p_previous_count bigint, p_new_count bigint, p_backed_up boolean,
  p_company_org_id uuid, p_client_ip inet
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
    OR p_client_ip IS NULL
    OR NOT EXISTS (SELECT 1 FROM uts.sso_connections AS c
      WHERE c.org_id = p_company_org_id AND c.status = 'active'
        AND c.workos_connection_id = live.sso_connection_id
        AND c.workos_organization_id = live.sso_organization_id)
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
    completed_at, expires_at, sso_auth_time, client_ip)
  VALUES (live.account_id, live.id, 'admin', p_passkey_id, checked_at, step_up_expires_at,
    live.auth_time, p_client_ip)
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
  p_client_ip inet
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
    p_assertion_jkt, p_assertion_jti, p_assertion_expires_at, p_company_org_id, p_client_ip) = 0);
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
  outcome := 'staff_proof_required';
  IF 'sso' <> ALL(live.amr) OR 'legacy_session' = ANY(live.amr)
    OR 'legacy_session' = ANY(live.handle_amr)
    OR NOT EXISTS (SELECT 1 FROM uts.sso_connections AS c
      WHERE c.org_id = p_company_org_id AND c.status = 'active'
        AND c.workos_connection_id = live.sso_connection_id
        AND c.workos_organization_id = live.sso_organization_id)
    OR live.auth_time <= checked_at - interval '12 hours' OR live.auth_time > checked_at
  THEN
    RETURN NEXT; RETURN;
  END IF;
  SELECT step.* INTO proof FROM uts.step_ups AS step
  WHERE step.browser_session_id = live.id AND step.account_id = live.account_id
    AND step.purpose = 'admin' AND step.sso_auth_time = live.auth_time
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
  uts.complete_staff_passkey_step_up(text, bytea, bytea, uuid, bigint, bigint, boolean, uuid, inet),
  uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, uuid, inet) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.complete_staff_passkey_step_up(text, bytea, bytea, uuid, bigint, bigint, boolean, uuid, inet),
  uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, uuid, inet) TO uts_app;
