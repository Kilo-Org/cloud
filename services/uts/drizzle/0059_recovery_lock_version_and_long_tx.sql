-- Two authority repairs Drizzle cannot express, and one repeated backfill.
--
-- 1. `uts.clear_credential_recovery` (0051, re-created in 0058) lifts a quarantine under an
--    operator's authority version. It must take `uts.lock_subject` before it locks the account
--    row, in the same order every other subject-authority writer takes them (0014 onward), and it
--    must treat every fence that can re-quarantine the account as newer than the caller's version:
--    the email fence, a credential import, a credential-removal fence and a web invalidation
--    floor each quarantine again after the clear would have answered. Checking only
--    `status_version` let a clear override one of them and leave the account quarantined for a
--    reason the operator had already read as settled.
-- 2. `uts.end_long_transactions_after` (0002) ended only the six original app, PAT and reader
--    logins. `uts_import` (0032) and the `uts_kid_revoker_a`/`_b` operator logins (0048) are the
--    same kind of UTS runtime login and are granted to `uts_owner` the same way, so an abandoned
--    transaction of theirs held the audit relay's oldest-open-transaction horizon for as long as
--    its session lived. The predicate now covers every `uts_*` login `uts_owner` is a member of.
--
-- The workflow-grant backfill repeats 0057/0058 idempotently so a grant inserted while they
-- rolled out also carries the `server_migration` provenance retirement reads.
SET LOCAL ROLE uts_owner;
--> statement-breakpoint

UPDATE uts.workflow_grants AS grant_row
   SET server_migration = true
 WHERE NOT grant_row.server_migration
   AND grant_row.purpose = 'git-forge'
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

-- The revoked-key table has one column, `kid`; the app role already reads it column-scoped
-- (0019). Granting the table scopes that read to every current and future column, which is what
-- the runtime's revocation lookup needs if it ever selects the row whole.
GRANT SELECT ON uts.runtime_delegation_revoked_keys TO uts_app;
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

  -- Every subject-authority writer locks the subject first and the account row second (0014);
  -- a clear that locked only the account row could take the pair in the other order and deadlock
  -- against an import or authority batch settling this subject.
  PERFORM uts.lock_subject(p_subject);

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

  -- The clear must not override a newer fence of any authority kind. A status move is the block it
  -- clears; an email, import, credential-removal or web-invalidation move quarantines the account
  -- again on its own, after this clear would have answered. Each one raising the account's fence
  -- past the caller's read means the caller's read is stale and the account's newest authority
  -- state must keep the quarantine.
  IF greatest(
       account.status_version,
       account.email_version,
       coalesce(account.credential_import_version, 0),
       coalesce((
         SELECT max(f.source_version) FROM uts.credential_removal_fences AS f
          WHERE f.subject = p_subject
       ), 0),
       coalesce((
         SELECT max(w.source_version) FROM uts.web_invalidation_floors AS w
          WHERE w.subject = p_subject
       ), 0)
     ) > p_source_version THEN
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
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.end_long_transactions_after(p_limit interval)
RETURNS TABLE (pid integer, login text, transaction_started_at timestamptz)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  stuck record;
BEGIN
  IF p_limit IS NULL OR p_limit < interval '1 second' THEN
    RAISE EXCEPTION 'p_limit must be at least 1 second' USING ERRCODE = '22023';
  END IF;
  FOR stuck IN
    SELECT activity.pid, activity.usename::text AS usename, activity.xact_start
    FROM pg_stat_activity AS activity
    WHERE (
        -- The logins 0000, 0032 and 0048 provisioning create, named explicitly so a cluster whose
        -- grants differ still ends them.
        activity.usename IN (
          'uts_app_a', 'uts_app_b', 'uts_pat_a', 'uts_pat_b', 'uts_reader_a', 'uts_reader_b',
          'uts_import', 'uts_kid_revoker_a', 'uts_kid_revoker_b'
        )
        -- Any later `uts_*` login that `uts_owner` may signal: PostgreSQL lets a role end only the
        -- sessions of roles whose privileges it has, and every UTS login is granted to the owner
        -- for exactly this.
        OR (activity.usename LIKE 'uts\_%' ESCAPE '\'
            AND pg_has_role('uts_owner'::name, activity.usesysid, 'MEMBER'))
      )
      AND activity.pid <> pg_backend_pid()
      AND activity.xact_start < clock_timestamp() - p_limit
  LOOP
    IF pg_terminate_backend(stuck.pid) THEN
      pid := stuck.pid;
      login := stuck.usename;
      transaction_started_at := stuck.xact_start;
      RETURN NEXT;
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint

-- Reject non-finite, sub-millisecond/pre-epoch, or unrepresentable revocation timestamps at the
-- database boundary BEFORE repairing pre-existing rows so concurrent writers cannot slip past.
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
-- Repair any pre-existing out-of-range revocation timestamps in one atomic statement after the
-- guard is active so backfill wire parsing (`PositiveInt` epoch milliseconds) never fails and
-- `revocations_stamp` cannot push an unchanged max-boundary expiry above `9999-12-31T23:59:59Z`.
UPDATE uts.revocations
   SET revoked_before = CASE
         WHEN revoked_before IS NULL THEN NULL
         WHEN NOT isfinite(revoked_before) OR revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
           THEN '1970-01-01T00:00:01Z'::timestamptz
         WHEN revoked_before > '9999-12-31T23:59:58Z'::timestamptz
           THEN '9999-12-31T23:59:58Z'::timestamptz
         ELSE revoked_before
       END,
       feed_expires_at = CASE
         WHEN kind = 'kid' AND (
           NOT isfinite(feed_expires_at)
           OR feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
           OR feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
         ) THEN greatest(revoked_at + interval '10 minutes', now() + interval '24 hours 5 seconds')
         WHEN NOT isfinite(feed_expires_at)
           OR feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
           OR feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
           OR (
             revoked_before IS NOT NULL
             AND (
               CASE
                 WHEN NOT isfinite(revoked_before) OR revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
                   THEN '1970-01-01T00:00:01Z'::timestamptz
                 WHEN revoked_before > '9999-12-31T23:59:58Z'::timestamptz
                   THEN '9999-12-31T23:59:58Z'::timestamptz
                 ELSE revoked_before
               END
             ) >= feed_expires_at
           )
         THEN greatest(
           revoked_at + interval '10 minutes',
           now() + interval '10 minutes',
           CASE
             WHEN revoked_before IS NULL THEN now()
             WHEN NOT isfinite(revoked_before) OR revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
               THEN '1970-01-01T00:00:02Z'::timestamptz
             WHEN revoked_before > '9999-12-31T23:59:58Z'::timestamptz
               THEN '9999-12-31T23:59:59Z'::timestamptz
             ELSE revoked_before + interval '1 second'
           END
         )
         WHEN feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz - greatest(now() - revoked_at, interval '0')
           THEN CASE
             WHEN feed_expires_at = '9999-12-31T23:59:59Z'::timestamptz THEN '9999-12-31T23:59:58.999Z'::timestamptz
             ELSE '9999-12-31T23:59:59Z'::timestamptz
           END
         ELSE feed_expires_at
       END
 WHERE NOT isfinite(feed_expires_at)
    OR feed_expires_at < '1970-01-01T00:00:00.001Z'::timestamptz
    OR feed_expires_at > '9999-12-31T23:59:59Z'::timestamptz
    OR (
      revoked_before IS NOT NULL AND (
        NOT isfinite(revoked_before)
        OR revoked_before < '1970-01-01T00:00:00.001Z'::timestamptz
        OR revoked_before > '9999-12-31T23:59:58Z'::timestamptz
      )
    );
--> statement-breakpoint
-- Enforce the same finite positive expiry bound inside `uts.revoke_signing_key`, which runs as
-- `uts_owner` (SECURITY DEFINER) and therefore bypasses the non-owner trigger.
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
  THEN
    RAISE EXCEPTION 'revocation expiry must be a finite positive timestamp' USING ERRCODE = '22023';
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
