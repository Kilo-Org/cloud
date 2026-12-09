-- Three revocation and audit repairs Drizzle cannot express:
--
-- 1. `uts.guard_revoked_at` (0034) is `BEFORE UPDATE OF revoked_at`, so an update that omits
--    `revoked_at` from its SET list never fires it, and the alphabetically later
--    `revocations_stamp` trigger then rewrites `revoked_at` to `now()` unchecked: a row whose
--    stored `revoked_at` sits ahead of `now()` moves backwards. The non-decreasing check now
--    lives inside `uts.stamp_revocation()` itself, which every insert and update runs.
-- 2. A `blocked_account` write stamped in the same millisecond as an `unblocked_account` for
--    the same subject can be merged either way by a feed object, so a re-block after an
--    unblock can drop silently. Such a write raises SQLSTATE 40001 and the caller's retryable
--    transaction reruns in a strictly later millisecond. The unblock flow's own same-transaction
--    shortening of the block row (to exactly ten minutes, beside its same-transaction unblock
--    row, as `uts.guard_revocation_progress` already carves out) stays allowed.
-- 3. `uts.revoke_signing_key` wrote its `ai.kilo.uts.kid.revoked` audit event on every call,
--    so a no-op retry of the same receipt emitted a duplicate success event. The event is now
--    written only when the upsert inserted the row or extended its feed expiry.
-- 4. The operator-only audit types (`ai.kilo.uts.kid.revoked`, `ai.kilo.uts.recovery.cleared`)
--    and the `recoveryCleared: true` attribute were writable by the app and import roles, so
--    either could forge the evidence of an operator action. A write-boundary guard reserves
--    them to `uts_owner` and the SECURITY DEFINER operator routines that run as it
--    (`uts.revoke_signing_key`, `uts.clear_credential_recovery`).
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.stamp_revocation() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND now() < OLD.revoked_at THEN
    RAISE EXCEPTION 'revocation publication time cannot decrease' USING ERRCODE = '40001';
  END IF;
  IF NEW.kind = 'blocked_account'
    AND EXISTS (
      SELECT 1 FROM uts.revocations AS unblock
      WHERE unblock.kind = 'unblocked_account' AND unblock.subject_id = NEW.subject_id
        AND floor(extract(epoch FROM unblock.revoked_at) * 1000)
          >= floor(extract(epoch FROM now()) * 1000)
    )
    AND NOT (
      TG_OP = 'UPDATE'
      AND NEW.feed_expires_at = now() + interval '10 minutes'
      AND EXISTS (
        SELECT 1 FROM uts.revocations AS unblock
        WHERE unblock.kind = 'unblocked_account' AND unblock.subject_id = NEW.subject_id
          AND unblock.revoked_at = now() AND unblock.feed_expires_at > NEW.feed_expires_at
      )
    )
  THEN
    RAISE EXCEPTION 'blocked_account revocation races an unblock in the same millisecond'
      USING ERRCODE = '40001';
  END IF;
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
  changed integer;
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
  GET DIAGNOSTICS changed = ROW_COUNT;

  -- Only a write that inserted the row or extended its feed expiry is a new revocation: a
  -- no-op retry returns the existing row for publication without a duplicate success event.
  IF changed > 0 THEN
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
  END IF;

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

CREATE FUNCTION uts.guard_operator_audit_event() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user <> 'uts_owner' AND (
    current_user IN ('uts_app', 'uts_import')
    OR pg_has_role(current_user, 'uts_app', 'USAGE')
    OR pg_has_role(current_user, 'uts_import', 'USAGE')
  ) AND (
    NEW.event_type IN ('ai.kilo.uts.kid.revoked', 'ai.kilo.uts.recovery.cleared')
    OR NEW.event #>> '{data,attributes,recoveryCleared}' = 'true'
  ) THEN
    RAISE EXCEPTION 'operator audit events require the operator role' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_operator_audit_event() FROM PUBLIC;
--> statement-breakpoint
-- Acquire the CREATE TRIGGER lock on `uts.audit_events` (the partitioned parent lock covers
-- its partitions) with `NOWAIT` inside a savepointed retry loop, as in
-- `0062_revocation_stamp_and_bounds.sql`, so the migration never queues behind an active
-- writer: a queued lock request would block every later insert until it lands, and live
-- audit writers run with a 1-second `lock_timeout`.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.audit_events IN SHARE ROW EXCLUSIVE MODE NOWAIT;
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
CREATE TRIGGER audit_events_guard_operator BEFORE INSERT ON uts.audit_events
FOR EACH ROW EXECUTE FUNCTION uts.guard_operator_audit_event();
--> statement-breakpoint

-- A mirror transaction that unblocks a subject and then removes its last strong credential
-- lands in credential recovery in the same transaction: the unblock row it just wrote must
-- not publish beside the recovery block (both would stamp in the same millisecond). This
-- narrow routine deletes only an `unblocked_account` row stamped by the caller's own current
-- transaction (`revoked_at = now()`), so neither role needs a general DELETE grant and an
-- unblock from any earlier transaction can never be retired through it.
CREATE FUNCTION uts.retire_same_tx_unblock(p_subject_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM uts.revocations
  WHERE kind = 'unblocked_account' AND subject_id = p_subject_id AND revoked_at = now();
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.retire_same_tx_unblock(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.retire_same_tx_unblock(text) TO uts_app, uts_import;
