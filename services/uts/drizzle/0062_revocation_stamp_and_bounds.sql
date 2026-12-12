-- Two revocation repairs Drizzle cannot express:
--
-- 1. `uts.stamp_revocation` (0006) kept an updated row's original lifetime by adding it to
--    `now()`. The app's unblock shortens a block to exactly ten minutes after having already
--    written the same ten minutes, so the row looked unchanged and the trigger re-inflated the
--    block by its old duration. `pat` rows keep their own 15-minute lifetime; every other update
--    keeps its expiry unless that expiry is already inside the minimum window for its kind.
-- 2. `uts.guard_revocation_progress` and `uts.revoke_signing_key` accepted any finite positive
--    timestamp, so a writer could pin a revocation row or a key receipt arbitrarily far into the
--    future. The cutoff must stay within five minutes of `revoked_at` and the expiry within 48
--    hours of it; the operator routine refuses the same 48-hour window.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.stamp_revocation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.feed_expires_at := now() + (NEW.feed_expires_at - NEW.revoked_at);
  ELSIF NEW.kind = 'pat' AND NEW.feed_expires_at IS NOT DISTINCT FROM OLD.feed_expires_at THEN
    NEW.feed_expires_at := now() + interval '15 minutes';
  ELSE
    NEW.feed_expires_at := greatest(
      NEW.feed_expires_at,
      now() + CASE WHEN NEW.kind = 'pat' THEN interval '15 minutes' ELSE interval '10 minutes' END
    );
  END IF;
  NEW.revoked_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.guard_revocation_progress() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT isfinite(NEW.feed_expires_at)
    OR NEW.feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
    OR NEW.feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
    OR (
      NEW.revoked_before IS NOT NULL
      AND (
        NOT isfinite(NEW.revoked_before)
        OR NEW.revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
        OR NEW.revoked_before > '9999-12-31T23:59:58Z'::timestamptz
      )
    )
  THEN
    RAISE EXCEPTION 'revocation timestamps must be finite positive timestamps' USING ERRCODE = '23514';
  END IF;
  IF NEW.revoked_before > NEW.revoked_at + interval '5 minutes'
    OR NEW.feed_expires_at > NEW.revoked_at + interval '48 hours'
  THEN
    RAISE EXCEPTION 'revocation timestamps exceed the permitted bounds' USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'unblocked_account' AND NOT EXISTS (
    SELECT 1 FROM uts.accounts
    WHERE id = NEW.subject_id AND status = 'active'
    FOR SHARE NOWAIT
  ) THEN
    RAISE EXCEPTION 'cannot publish an unblock for an inactive account' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (
    NEW.revoked_before < OLD.revoked_before OR (
      NEW.feed_expires_at < OLD.feed_expires_at AND NOT (
        NEW.kind = 'blocked_account'
        AND NEW.feed_expires_at = now() + interval '10 minutes'
        AND EXISTS (
          SELECT 1 FROM uts.revocations AS unblock
          WHERE unblock.kind = 'unblocked_account' AND unblock.subject_id = OLD.subject_id
            AND unblock.revoked_at = now() AND unblock.feed_expires_at > NEW.feed_expires_at
        )
      )
    )
  ) THEN
    RAISE EXCEPTION 'revocation cutoff and expiry must not regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.revoke_signing_key(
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
  IF p_feed_expires_at IS NULL
    OR NOT isfinite(p_feed_expires_at)
    OR p_feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
    OR p_feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
    OR p_feed_expires_at > now() + interval '48 hours'
  THEN
    RAISE EXCEPTION 'revocation expiry must be a finite positive timestamp within 48 hours' USING ERRCODE = '22023';
  END IF;

  -- A late first write inside the final 10 minutes of the receipt window still satisfies the
  -- table's 10-minute lifetime check on INSERT; an identical retry compares against the stable
  -- `p_feed_expires_at` so repeating the same receipt never slides an existing row forward.
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('kid', p_kid, greatest(p_feed_expires_at, now() + interval '10 minutes'))
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO UPDATE
    SET feed_expires_at = excluded.feed_expires_at
    WHERE uts.revocations.feed_expires_at < p_feed_expires_at;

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
$$;
--> statement-breakpoint
-- Acquire SHARE ROW EXCLUSIVE on `uts.revocations` with `NOWAIT` inside a savepointed retry loop
-- (matching `0056_drop_org_authority_tables.sql`) so the migration closes the preflight race
-- against concurrent writers without queueing ahead of incoming 1-second-timeout revocation traffic.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.revocations IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint

-- The trigger and routine above bound every later write. A row written before them may already
-- sit outside the same bounds, where the new trigger's guards compare against it and refuse an
-- update forever, so the deploy stops here and names the repair instead of half-applying.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM uts.revocations
    WHERE (revoked_before IS NOT NULL AND revoked_before > revoked_at + interval '5 minutes')
       OR feed_expires_at > revoked_at + interval '48 hours'
  ) THEN
    RAISE EXCEPTION 'existing uts.revocations rows exceed the 5-minute cutoff or 48-hour expiry bound'
      USING ERRCODE = '23514';
  END IF;
END
$$;
