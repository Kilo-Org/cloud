SET LOCAL ROLE uts_owner;

-- Staff grants are issuer records, not OAuth scopes or bearer tokens. The BFF can
-- obtain one only with its current browser handle and a fresh client assertion.
CREATE FUNCTION uts.issue_web_staff_grant(
  p_environment text,
  p_handle_hash bytea,
  p_assertion_jkt bytea,
  p_assertion_jti text,
  p_assertion_expires_at timestamptz,
  p_company_connection text,
  p_company_organization text,
  p_client_ip inet
) RETURNS TABLE (outcome text, subject_id text, web_session_id uuid, grant_id uuid, grant_end timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live uts.browser_sessions%ROWTYPE;
  proof uts.step_ups%ROWTYPE;
  grant_ip inet;
BEGIN
  PERFORM uts.require_inputs('uts.issue_web_staff_grant',
    p_environment IS NOT NULL AND p_handle_hash IS NOT NULL AND p_assertion_jkt IS NOT NULL
    AND p_assertion_jti IS NOT NULL AND p_assertion_expires_at IS NOT NULL
    AND p_company_connection IS NOT NULL AND p_company_organization IS NOT NULL
    AND p_client_ip IS NOT NULL);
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
  outcome := 'staff_proof_required';
  IF 'sso' <> ALL(live.amr) OR 'legacy_session' = ANY(live.amr)
    OR 'legacy_session' = ANY(live.handle_amr)
    OR live.sso_connection_id IS DISTINCT FROM p_company_connection
    OR live.sso_organization_id IS DISTINCT FROM p_company_organization
    OR live.auth_time <= now() - interval '12 hours' OR live.auth_time > now()
  THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT step.* INTO proof FROM uts.step_ups AS step
  WHERE step.browser_session_id = live.id AND step.account_id = live.account_id
    AND step.purpose = 'gate' AND step.expires_at > now()
    AND step.completed_at > greatest(live.auth_time, now() - interval '5 minutes')
    AND step.completed_at <= now()
  ORDER BY step.completed_at DESC, step.id
  LIMIT 1 FOR UPDATE OF step;
  IF NOT FOUND THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- Taking the proof's row lock serializes its first use. Its staff grant cannot
  -- move to a different network address or renew the original proof's lifetime.
  SELECT step.id, step.expires_at, step.client_ip INTO grant_id, grant_end, grant_ip
  FROM uts.step_ups AS step
  WHERE step.browser_session_id = live.id AND step.account_id = live.account_id
    AND step.purpose = 'admin' AND step.completed_at = proof.completed_at
    AND step.passkey_credential_id = proof.passkey_credential_id;
  IF FOUND THEN
    IF grant_ip IS DISTINCT FROM p_client_ip OR grant_end <= now() THEN
      grant_id := NULL;
      grant_end := NULL;
      RETURN NEXT;
      RETURN;
    END IF;
  ELSE
    grant_end := least(proof.expires_at, proof.completed_at + interval '5 minutes',
      live.auth_time + interval '12 hours', live.expires_at, live.idle_expires_at);
    INSERT INTO uts.step_ups (
      account_id, browser_session_id, purpose, passkey_credential_id,
      completed_at, expires_at, sso_auth_time, client_ip
    ) VALUES (
      live.account_id, live.id, 'admin', proof.passkey_credential_id,
      proof.completed_at, grant_end, live.auth_time, p_client_ip
    ) RETURNING id INTO grant_id;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.step_up.completed', 3002, 99, 'success', NULL, live.account_id,
      jsonb_build_object('stepUpId', grant_id, 'purpose', 'admin',
        'passkeyId', proof.passkey_credential_id, 'sessionId', live.id)
    );
  END IF;
  outcome := 'issued';
  subject_id := live.account_id;
  web_session_id := live.id;
  RETURN NEXT;
END
$$;

REVOKE ALL ON FUNCTION uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, text, text, inet) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.issue_web_staff_grant(text, bytea, bytea, text, timestamptz, text, text, inet) TO uts_app;
