-- The durable provenance of a server-migration workflow grant, and the credential-recovery
-- clear's idempotency under a newer quarantine.
--
-- `workflow_grants.server_migration` records on the grant itself what the backfill's creation
-- audit event recorded only in the 7-day audit partitions, so retirement keeps working after the
-- partition is gone. `retired_workflow_migrations` is the cancellation tombstone whose feed entry
-- (`revocations`, 20 minutes) expires, so a delayed mint more than that window after its
-- retirement can never recreate the grant the backfill abandoned.
--
-- `uts.clear_credential_recovery` is re-created so an operation id whose receipt already exists
-- (a re-quarantined account, or a concurrent clear for another subject) answers a terminal
-- conflict instead of colliding on the receipt primary key and surfacing as a 503.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Backfill the grant's own provenance from the creation event the audited migration wrote. The
-- window bounds the read to each grant's own audit partition, exactly as the runtime fallback
-- does: both rows share the transaction's `now()`.
UPDATE uts.workflow_grants AS grant_row
   SET server_migration = true
 WHERE grant_row.purpose = 'git-forge'
   AND grant_row.requesting_workload = 'web'
   AND EXISTS (
     SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.created_at BETWEEN grant_row.created_at - interval '1 minute'
                                 AND grant_row.created_at + interval '1 minute'
        AND audit.event_type = 'ai.kilo.uts.workflow_grant.created'
        AND audit.account_id = grant_row.account_id
        AND audit.event #>> '{data,attributes,grantId}' = grant_row.id::text
        AND audit.event #>> '{data,attributes,source}' = 'server_migration'
   );
--> statement-breakpoint

GRANT SELECT ON uts.retired_workflow_migrations TO uts_app;
--> statement-breakpoint
GRANT INSERT (grant_id, account_id) ON uts.retired_workflow_migrations TO uts_app;
--> statement-breakpoint
GRANT INSERT (server_migration) ON uts.workflow_grants TO uts_app;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.clear_credential_recovery(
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

  -- Claim the operation id before any write that answers it. A repeat whose receipt already
  -- committed (the account was quarantined again) neither replays nor writes a second receipt.
  -- Two concurrent clears carrying the same id for different subjects lock different accounts and
  -- both reach this claim: the receipt's primary key serializes them, and the loser inserts no row
  -- and answers the terminal conflict instead of colliding on the insert as a 503. Nothing below
  -- is written until this claim succeeds, so the loser leaves the newer quarantine in place and
  -- the caller starts a new operation.
  INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, feed_entries,
    expires_at)
  VALUES (p_operation_id, 'unblock', p_subject, p_source_version,
    jsonb_build_array(jsonb_build_object(
      'kind', 'unblocked_account',
      'id', p_subject,
      'revoked_before', NULL,
      'revoked_at', floor(extract(epoch FROM now()) * 1000)::bigint,
      'expires_at', floor(extract(epoch FROM now() + interval '20 minutes') * 1000)::bigint)),
    now() + interval '7 days')
  ON CONFLICT (operation_id) DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the operation id already cleared an earlier quarantine'
      USING ERRCODE = '23514', CONSTRAINT = 'credential_recovery_operation_conflict';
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

  -- The account's fence moves to the operator's version, and the claim above names exactly that
  -- version: every authority guard compares the two.
  new_version := p_source_version;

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
$$;
