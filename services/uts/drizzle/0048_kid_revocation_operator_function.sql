-- The emergency signing-key removal's write (design 5.7). A `kid` revocation may not come from the
-- app role directly: `uts.revocations_guard_operator_key` (0028) refuses any `kid` row from a role
-- other than `uts_owner`. This definer routine is the one narrow path the app login may take: it
-- inserts or extends the `kid` entry and writes its audit row together, and nothing else. Running
-- as `uts_owner` satisfies the guard on its own insert; a direct `uts_app` insert still raises
-- SQLSTATE 42501.
--
-- The app login may execute this routine, so its word is never enough: before any write, the
-- routine re-reads the claimed operator session with the very predicates `readStaffStepUp`
-- (src/keys/revoke-store.ts) applies for the route — a live `uts.browser_sessions` row, by its id
-- and for the named account, active and unexpired, its account active and not revoked since the
-- handle was issued (`subjectNotRevoked`, including the account's own `revoked_before` cutoff),
-- signed in with a passkey within the last 10 minutes. No such session raises 42501, so a forged
-- caller can neither revoke a key nor attribute the audit row to an arbitrary account.
CREATE FUNCTION uts.revoke_signing_key(
  p_environment text,
  p_kid text,
  p_feed_expires_at timestamptz,
  p_actor_account_id text,
  p_signer integer,
  p_revoke_until double precision,
  p_staff_session_id text
) RETURNS TABLE (
  kind text,
  id text,
  revoked_before timestamptz,
  revoked_at double precision,
  expires_at double precision
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  event_id uuid := gen_random_uuid();
BEGIN
  IF p_environment NOT IN ('development', 'staging', 'production') THEN
    RAISE EXCEPTION 'unknown environment' USING ERRCODE = '22023';
  END IF;
  IF p_actor_account_id IS NULL OR length(p_actor_account_id) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'an operator account is required' USING ERRCODE = '22023';
  END IF;
  IF p_staff_session_id IS NULL
     OR p_staff_session_id !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RAISE EXCEPTION 'no live stepped-up operator session' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM uts.browser_sessions AS s
      JOIN uts.accounts AS a ON a.id = s.account_id
     WHERE s.id = p_staff_session_id::uuid
       AND s.account_id = p_actor_account_id
       AND s.status = 'active'
       AND s.idle_expires_at > now()
       AND s.expires_at > now()
       AND a.status = 'active'
       AND s.handle_amr @> array['passkey']::uts.auth_method[]
       AND s.handle_auth_time > now() - interval '10 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM uts.revocations AS r
          WHERE r.kind = 'subject'
            AND r.subject_id = s.account_id
            AND r.revoked_before >= s.handle_issued_at
       )
       AND NOT EXISTS (
         SELECT 1 FROM uts.accounts AS cutoff
          WHERE cutoff.id = s.account_id
            AND cutoff.revoked_before >= s.handle_issued_at
       )
  ) THEN
    RAISE EXCEPTION 'no live stepped-up operator session' USING ERRCODE = '42501';
  END IF;

  -- A repeat inside the window changes nothing; the select below still returns the live row.
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('kid', p_kid, p_feed_expires_at)
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO UPDATE
    SET feed_expires_at = excluded.feed_expires_at
    WHERE uts.revocations.feed_expires_at < excluded.feed_expires_at;

  INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
  VALUES (
    event_id,
    'ai.kilo.uts.kid.revoked',
    p_actor_account_id,
    jsonb_build_object(
      'specversion', '1.0',
      'id', event_id::text,
      'source', 'kilo:uts:' || p_environment,
      'type', 'ai.kilo.uts.kid.revoked',
      'datacontenttype', 'application/json',
      'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'data', jsonb_build_object(
        'classUid', 6003,
        'activityId', 4,
        'outcome', 'success',
        'actor', jsonb_build_object('kind', 'user', 'id', p_actor_account_id),
        'attributes', jsonb_strip_nulls(jsonb_build_object(
          'kid', p_kid,
          'signer', p_signer,
          'revokeUntil', p_revoke_until,
          'requestingWorkload', 'web',
          'staffSessionId', p_staff_session_id
        ))
      )
    )
  );

  RETURN QUERY
    SELECT 'kid'::text,
           r.subject_id,
           r.revoked_before,
           floor(extract(epoch FROM r.revoked_at) * 1000)::double precision,
           floor(extract(epoch FROM r.feed_expires_at) * 1000)::double precision
      FROM uts.revocations AS r
     WHERE r.kind = 'kid' AND r.subject_id = p_kid;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.revoke_signing_key(text, text, timestamptz, text, integer, double precision, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.revoke_signing_key(text, text, timestamptz, text, integer, double precision, text) TO uts_app;
