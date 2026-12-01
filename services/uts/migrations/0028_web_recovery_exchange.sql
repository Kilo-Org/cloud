-- A recovery code's PKCE slot commits to the signed Web recovery request. The mint
-- Worker supplies the resulting challenge, the exact request time, and the subject
-- from the confidential client's token assertion. Check them before the ordinary
-- exchange can consume the code, rotate a handle, or write issuance audit data.
SET LOCAL ROLE uts_owner;

CREATE FUNCTION uts.exchange_web_recovery_code(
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

  -- Keep both rows locked through the guarded call. An issuer browser session,
  -- not a legacy bridge or a fresher step-up on an old sign-in, must meet the fence.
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
    p_assertion_jkt, p_assertion_jti, p_assertion_expires_at, p_handle_hash, p_scopes, p_resources
  );
END
$$;

REVOKE ALL ON FUNCTION uts.exchange_web_recovery_code(
  text, bytea, text, text, text, bytea, text, timestamptz, bytea, text[], text[], text, timestamptz
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.exchange_web_recovery_code(
  text, bytea, text, text, text, bytea, text, timestamptz, bytea, text[], text[], text, timestamptz
) TO uts_app;
