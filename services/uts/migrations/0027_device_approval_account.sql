-- Show the live issuer session's primary email with a pending device code, and let the holder
-- of the issuer cookie end just that session.
SET LOCAL ROLE uts_owner;

-- The added result column is ignored by Workers that still use the old result shape.
DROP FUNCTION uts.read_device_code(bytea, bytea, inet);

CREATE FUNCTION uts.read_device_code(
  p_user_code_hash bytea,
  p_session_token_hash bytea,
  p_client_ip inet
)
RETURNS TABLE (
  outcome text,
  code_client_id text,
  code_scopes text[],
  code_created_at timestamptz,
  code_expires_at timestamptz,
  code_user_agent text,
  code_country text,
  code_city text,
  account_email text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  live record;
  entry_network inet := uts.client_network(p_client_ip);
BEGIN
  SELECT * INTO live FROM uts.live_browser_session(p_session_token_hash);
  IF NOT FOUND THEN
    outcome := 'no_session';
    RETURN NEXT;
    RETURN;
  END IF;
  IF NOT uts.user_code_entries_left(live.account_id, entry_network) THEN
    outcome := 'too_many_attempts';
    RETURN NEXT;
    RETURN;
  END IF;
  SELECT code.client_id, code.scopes, code.created_at, code.expires_at, code.user_agent,
    code.country, code.city, account.primary_email
  INTO code_client_id, code_scopes, code_created_at, code_expires_at, code_user_agent,
    code_country, code_city, account_email
  FROM uts.device_codes AS code
  JOIN uts.accounts AS account ON account.id = live.account_id AND account.status = 'active'
  WHERE code.user_code_hash = p_user_code_hash
    AND code.status = 'pending'
    AND code.expires_at > now();
  IF NOT FOUND THEN
    PERFORM uts.count_user_code_failure(live.account_id, entry_network);
    outcome := 'unknown_code';
    RETURN NEXT;
    RETURN;
  END IF;
  outcome := 'pending';
  RETURN NEXT;
END
$$;

-- The issuer cookie and any web handle on the row share its lifetime and sid. Like a web
-- session end, this writes one session feed entry, never a subject-wide revocation. A repeat
-- can republish that entry without writing another audit event.
CREATE FUNCTION uts.end_issuer_browser_session(p_environment text, p_token_hash bytea)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ended_id uuid;
  ended_account text;
BEGIN
  PERFORM uts.require_inputs('uts.end_issuer_browser_session',
    p_environment IS NOT NULL AND p_token_hash IS NOT NULL);

  UPDATE uts.browser_sessions AS session
  SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
  WHERE session.token_hash = p_token_hash AND session.status = 'active'
  RETURNING session.id, session.account_id INTO ended_id, ended_account;

  IF FOUND THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('session', ended_id::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
    PERFORM uts.write_audit_event(
      p_environment, 'ai.kilo.uts.session.revoked', 3002, 2, 'success', NULL, ended_account,
      jsonb_build_object(
        'sessionKind', 'browser',
        'sessionId', ended_id,
        'reason', 'sign_out',
        'extent', 'current_session',
        'ended', 1
      )
    );
  ELSE
    SELECT session.id INTO ended_id FROM uts.browser_sessions AS session
    WHERE session.token_hash = p_token_hash;
    IF NOT FOUND THEN
      RETURN '[]'::jsonb;
    END IF;
  END IF;

  RETURN uts.live_feed_entries('session', ended_id::text);
END
$$;

GRANT EXECUTE ON FUNCTION
  uts.read_device_code(bytea, bytea, inet),
  uts.end_issuer_browser_session(text, bytea)
TO uts_app;
