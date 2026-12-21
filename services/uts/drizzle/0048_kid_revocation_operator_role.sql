-- The emergency signing-key removal's write (design 5.7): `uts.revoke_signing_key`, the one
-- narrow path to a `kid` revocation row. `uts.revocations_guard_operator_key` (0028) refuses any
-- `kid` row from a role other than `uts_owner`, and `uts_owner` is NOLOGIN (0000) and stays so,
-- so the routine is owned by `uts_owner` and runs as it (SECURITY DEFINER), while EXECUTE is
-- granted only to the dedicated capability role `uts_kid_revoker`, which holds no table
-- privilege at all. The app login never holds this capability, so it can neither write a `kid`
-- revocation directly nor execute the routine, and 0028's guard stays exactly as written.
--
-- This migration is lease-compatible: it creates no role and changes no role (the shipped
-- migration workflow's STS lease is NOCREATEROLE). Cluster roles are provisioned by an operator
-- from `scripts/provision-kid-revoker-roles.sql`, before or after this migration; the final
-- statement grants USAGE/EXECUTE only when `uts_kid_revoker` already exists, and the script
-- grants them itself when run afterwards, so either order converges.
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
REVOKE ALL ON FUNCTION uts.revoke_signing_key(text, text, timestamp with time zone, text, integer, double precision, text) FROM PUBLIC;--> statement-breakpoint
DO $kid_revoker_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_kid_revoker') THEN
    GRANT USAGE ON SCHEMA uts TO uts_kid_revoker;
    GRANT EXECUTE ON FUNCTION uts.revoke_signing_key(text, text, timestamp with time zone, text, integer, double precision, text) TO uts_kid_revoker;
  END IF;
END
$kid_revoker_grants$;
