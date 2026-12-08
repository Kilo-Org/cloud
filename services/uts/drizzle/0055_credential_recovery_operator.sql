-- The credential-recovery clear: `uts.clear_credential_recovery`, the one narrow path that takes
-- an account out of its `credential_recovery_required` quarantine.
--
-- 0025's `accounts_guard_recovery_stop` refused every clear of that flag, from every role, so a
-- quarantine could only be lifted by disabling a trigger. This migration keeps that refusal for
-- every role but the schema owner and gives the owner one audited routine that writes the whole
-- operation: the receipt, the audit row naming the operator, the account's own `unblocked_account`
-- feed entry and the account update.
--
-- The routine is owned by `uts_owner` (NOLOGIN, 0000) and runs as it (SECURITY DEFINER), so the
-- 0028 authority guards — which each exempt `current_user = 'uts_owner'` — see the evidence this
-- one statement writes, and 0025's trigger no longer refuses it. EXECUTE is granted only to the
-- `uts_kid_revoker` capability role (0048), which holds no table privilege: the app login can
-- neither clear the flag directly nor call the routine.
--
-- This migration is lease-compatible: it creates no role and changes no role. The role that
-- already serves `IDENTITY_STORE_OPERATOR` in production (`uts_kid_revoker_a`/`_b`) runs both
-- staff routines, so no Hyperdrive config or password rotation is needed. The final block grants
-- USAGE/EXECUTE only when `uts_kid_revoker` exists, and `scripts/provision-kid-revoker-roles.sql`
-- grants them itself when it runs afterwards, so either order converges.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DROP TRIGGER accounts_guard_recovery_stop ON uts.accounts;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_recovery_stop BEFORE UPDATE OF credential_recovery_required ON uts.accounts
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.credential_recovery_required
  AND NOT NEW.credential_recovery_required)
EXECUTE FUNCTION uts.guard_account_recovery_stop();
--> statement-breakpoint
CREATE FUNCTION uts.clear_credential_recovery(
  p_environment text,
  p_subject text,
  p_operation_id uuid,
  p_source_version bigint,
  p_actor_account_id text,
  p_staff_session_id text
) RETURNS TABLE (
  kind text,
  id text,
  revoked_before timestamptz,
  revoked_at double precision,
  expires_at double precision,
  replayed boolean
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  event_id uuid := gen_random_uuid();
  account uts.accounts%ROWTYPE;
  new_version bigint;
BEGIN
  IF p_environment NOT IN ('development', 'staging', 'production') THEN
    RAISE EXCEPTION 'unknown environment' USING ERRCODE = '22023';
  END IF;
  IF p_subject IS NULL OR length(p_subject) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'a subject is required' USING ERRCODE = '22023';
  END IF;
  IF p_source_version IS NULL OR p_source_version < 0 OR p_source_version > 9007199254740991 THEN
    RAISE EXCEPTION 'an authority version is required' USING ERRCODE = '22023';
  END IF;
  IF p_actor_account_id IS NULL OR length(p_actor_account_id) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'an operator account is required' USING ERRCODE = '22023';
  END IF;
  IF p_staff_session_id IS NULL OR length(p_staff_session_id) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'an operator session is required' USING ERRCODE = '22023';
  END IF;

  SELECT a.* INTO account FROM uts.accounts AS a WHERE a.id = p_subject FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such account'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_no_account';
  END IF;

  IF NOT account.credential_recovery_required THEN
    -- Only this operation's own receipt plus the audit row this routine writes prove the earlier
    -- clear committed: an ordinary `unblock` writes the same `unblocked_account` row and its own
    -- receipt, so the feed row and receipt alone would let another operation answer as a replay of
    -- the staff clear. The `recoveryCleared` attribute names this routine, not the app's unblock.
    -- A repeat answers the entry that clear published while its 20-minute window lasts, and the
    -- same success once that window has passed.
    IF EXISTS (
      SELECT 1 FROM uts.subject_operations AS o
       WHERE o.operation_id = p_operation_id
         AND o.target = p_subject
         AND o.operation = 'unblock'
    ) AND EXISTS (
      SELECT 1 FROM uts.audit_events AS e
       WHERE e.event_type = 'ai.kilo.uts.subject.unblocked'
         AND e.account_id = p_subject
         AND e.event #>> '{data,attributes,operationId}' = p_operation_id::text
         AND e.event #>> '{data,attributes,recoveryCleared}' = 'true'
    ) THEN
      RETURN QUERY
        SELECT 'unblocked_account'::text,
               r.subject_id,
               r.revoked_before,
               floor(extract(epoch FROM r.revoked_at) * 1000)::double precision,
               floor(extract(epoch FROM r.feed_expires_at) * 1000)::double precision,
               true
          FROM uts.revocations AS r
         WHERE r.kind = 'unblocked_account' AND r.subject_id = p_subject
           AND r.revoked_at > now() - interval '20 minutes';
      IF NOT FOUND THEN
        -- The receipt still proves the replay even after its feed entry expired: answer the flag
        -- alone, which the caller reads before it parses any feed entry.
        RETURN QUERY SELECT 'unblocked_account'::text, NULL::text, NULL::timestamptz,
          NULL::double precision, NULL::double precision, true;
      END IF;
      RETURN;
    END IF;
    RAISE EXCEPTION 'credential recovery is not required'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_not_required';
  END IF;

  -- The block must have been in place for a minute, the floor 0028's unblock guard keeps and the
  -- app's own unblock waits out: a block-then-unblock inside a minute would otherwise erase a
  -- block before a verifier could have seen it.
  IF account.blocked_at IS NULL OR account.blocked_at > now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'the block is too recent to clear'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_block_too_recent';
  END IF;

  -- A prepared authority hold is a batch mid-flight against this very account: clearing under it
  -- would race the hold's own settle, so the operator waits for it to commit or abort.
  IF EXISTS (
    SELECT 1 FROM uts.authority_holds AS h
     WHERE h.subject = p_subject AND h.state = 'prepared'
  ) THEN
    RAISE EXCEPTION 'an authority hold is in progress'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_hold_active';
  END IF;

  -- An unresolved mailbox move still holds the old and new address: its own settlement would write
  -- an authority event this clear would immediately poison back into `credential_recovery_required`.
  IF EXISTS (
    SELECT 1 FROM uts.pending_mailbox_moves AS m WHERE m.subject = p_subject
  ) THEN
    RAISE EXCEPTION 'a mailbox move is unresolved'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_mailbox_pending';
  END IF;

  -- The clear must not override a newer fence: if the account's version already moved past the
  -- caller's read (an access block committed and reached UTS after Web's precheck), this clear is
  -- stale and is refused instead of clearing the newer block.
  IF account.status_version > p_source_version THEN
    RAISE EXCEPTION 'the authority version moved past this clear'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_stale_version';
  END IF;

  -- The account's fence moves to the operator's version, and the receipt names exactly that
  -- version: every authority guard compares the two.
  new_version := p_source_version;

  INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, feed_entries,
    expires_at)
  VALUES (p_operation_id, 'unblock', p_subject, new_version,
    jsonb_build_array(jsonb_build_object(
      'kind', 'unblocked_account',
      'id', p_subject,
      'revoked_before', NULL,
      'revoked_at', floor(extract(epoch FROM now()) * 1000)::bigint,
      'expires_at', floor(extract(epoch FROM now() + interval '20 minutes') * 1000)::bigint)),
    now() + interval '7 days');

  INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
  VALUES (
    event_id,
    'ai.kilo.uts.subject.unblocked',
    p_subject,
    jsonb_build_object(
      'specversion', '1.0',
      'id', event_id::text,
      'source', 'kilo:uts:' || p_environment,
      'type', 'ai.kilo.uts.subject.unblocked',
      'datacontenttype', 'application/json',
      'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'data', jsonb_build_object(
        'classUid', 3001,
        'activityId', 99,
        'outcome', 'success',
        'actor', jsonb_build_object('kind', 'user', 'id', p_actor_account_id),
        'attributes', jsonb_strip_nulls(jsonb_build_object(
          'operationId', p_operation_id::text,
          'reason', 'access_unblock',
          'requestedBy', p_actor_account_id,
          'requestingWorkload', 'web',
          'sourceVersion', new_version,
          'staffSessionId', p_staff_session_id,
          'recoveryCleared', true
        ))
      )
    )
  );

  INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
  VALUES ('unblocked_account', p_subject, now(), now() + interval '20 minutes')
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO UPDATE SET
    revoked_at = excluded.revoked_at,
    feed_expires_at = greatest(uts.revocations.feed_expires_at, excluded.feed_expires_at);

  -- The block's own feed window shrinks to the ten minutes the app's unblock leaves it: the
  -- account is active again, and the block entry must not outlive the unblock it precedes.
  UPDATE uts.revocations
     SET feed_expires_at = now() + interval '10 minutes'
   WHERE uts.revocations.kind = 'blocked_account'
     AND uts.revocations.subject_id = p_subject
     AND uts.revocations.feed_expires_at > now();

  UPDATE uts.accounts
     SET status = 'active',
         blocked_at = NULL,
         credential_recovery_required = false,
         status_version = new_version,
         updated_at = now()
   WHERE uts.accounts.id = p_subject;

  RETURN QUERY
    SELECT 'unblocked_account'::text,
           r.subject_id,
           r.revoked_before,
           floor(extract(epoch FROM r.revoked_at) * 1000)::double precision,
           floor(extract(epoch FROM r.feed_expires_at) * 1000)::double precision,
           false
      FROM uts.revocations AS r
     WHERE r.kind = 'unblocked_account' AND r.subject_id = p_subject;
END
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.clear_credential_recovery(text, text, uuid, bigint, text, text) FROM PUBLIC;--> statement-breakpoint
DO $recovery_operator_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'uts_kid_revoker') THEN
    GRANT USAGE ON SCHEMA uts TO uts_kid_revoker;
    GRANT EXECUTE ON FUNCTION uts.clear_credential_recovery(text, text, uuid, bigint, text, text) TO uts_kid_revoker;
  END IF;
END
$recovery_operator_grants$;
