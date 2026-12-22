SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The revocation feed entries a recovery-committing hold wrote, kept on the hold so a retried
-- status or commit can republish them and answer the recovery refusal again if the first publish
-- did not finish.
ALTER TABLE uts.authority_holds ADD COLUMN recovery_feed_entries jsonb;
--> statement-breakpoint
-- Added NOT VALID so live authority_holds reads and writes never wait on an inline full-table
-- validation; 0161 validates the check under SHARE UPDATE EXCLUSIVE.
ALTER TABLE uts.authority_holds ADD CONSTRAINT authority_holds_recovery_feed_entries_check
  CHECK (recovery_feed_entries IS NULL OR jsonb_typeof(recovery_feed_entries) = 'array') NOT VALID;
--> statement-breakpoint

GRANT SELECT (recovery_feed_entries), UPDATE (recovery_feed_entries)
  ON uts.authority_holds TO uts_app;
--> statement-breakpoint

-- A hold commit that leaves an active account with no way back in quarantines the account and
-- commits the hold in the same transaction. The account update carries no subject_operations
-- receipt, so admit it only with the committed recovery hold, its audit event, the revocation
-- feed rows, a credential-authority effect, and no remaining sign-in method or passkey.
CREATE OR REPLACE FUNCTION uts.guard_account_status_operation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- A hold masks only the admission state. It does not publish an access block or move an authority fence.
  IF (NEW.status_version, NEW.revoked_before, NEW.credential_recovery_required)
      IS NOT DISTINCT FROM (OLD.status_version, OLD.revoked_before, OLD.credential_recovery_required)
    AND EXISTS (SELECT 1 FROM uts.authority_holds AS hold LEFT JOIN uts.accounts AS account ON account.id = hold.subject
      WHERE hold.subject = NEW.id AND (
        (hold.state = 'prepared' AND hold.saved_status IS NOT NULL AND account.status = 'blocked'
          AND (hold.saved_blocked_at IS NULL OR account.blocked_at = hold.saved_blocked_at)
          AND (((NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (account.status, account.blocked_at)
              AND NEW.blocked_at = coalesce(OLD.blocked_at, now()))
            OR (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (hold.saved_status, hold.saved_blocked_at)
            OR EXISTS (
              SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.subject_operations AS receipt USING (operation_id)
              WHERE effect.intent_id = hold.intent_id AND effect.position = hold.applied_count
                AND effect.settled_result IS NOT NULL AND receipt.target = hold.subject AND receipt.created_at = now())))
        OR (hold.state = 'prepared' AND account.id IS NULL
          AND (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (hold.saved_status, hold.saved_blocked_at)
          AND EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone
            JOIN uts.authority_hold_effects AS effect USING (operation_id)
            WHERE effect.intent_id = hold.intent_id AND effect.settled_result IS NOT NULL
              AND tombstone.subject = hold.subject AND tombstone.reason = 'account_deleted'
              AND tombstone.created_at = now()))
        OR (hold.state IN ('committed', 'aborted') AND hold.resolved_at = now()
          AND (NEW.status, NEW.blocked_at) IS NOT DISTINCT FROM (account.status, account.blocked_at))))
  THEN
    RETURN NULL;
  END IF;

  IF NEW.status_version = OLD.status_version
    AND NEW.status = 'blocked'
    AND NEW.blocked_at IS NOT NULL
    AND NEW.credential_recovery_required
    AND (NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before OR EXISTS (
      SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = NEW.id
        AND revoked_at = now() AND revoked_before = NEW.revoked_before))
    AND EXISTS (
      SELECT 1 FROM uts.authority_holds AS hold
      JOIN uts.audit_events AS audit ON audit.account_id = hold.subject
        AND audit.created_at = now() AND audit.txid = pg_current_xact_id()
        AND audit.event_type = 'ai.kilo.uts.authority_hold.committed'
        AND audit.event #>> '{data,attributes,intentId}' = hold.intent_id::text
        AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true'
      WHERE hold.subject = NEW.id AND hold.state = 'committed'
        AND hold.resolved_at = now()
        AND hold.saved_status IS NULL AND hold.saved_blocked_at IS NULL
        AND EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect
          WHERE effect.intent_id = hold.intent_id
            AND effect.effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
        AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.id
          UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.id)
        AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
          AND subject_id = NEW.id AND revoked_at = now())
        AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject'
          AND subject_id = NEW.id AND revoked_at = now())
    )
  THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS receipt JOIN uts.audit_events AS audit
    ON audit.account_id = receipt.target AND audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = NEW.id AND receipt.created_at = now() AND (
      NOT EXISTS (SELECT 1 FROM uts.authority_holds AS hold WHERE hold.subject = NEW.id AND hold.state = 'prepared'
        AND NOT EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect
          WHERE effect.intent_id = hold.intent_id AND effect.operation_id = receipt.operation_id
            AND effect.settled_result IS NOT NULL))
    ) AND (
      (audit.event_type = 'ai.kilo.uts.subject.status_version_advanced'
        AND receipt.source_version = NEW.status_version AND NEW.status_version > OLD.status_version
        AND (NEW.status, NEW.blocked_at, NEW.revoked_before, NEW.credential_recovery_required)
          IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.revoked_before, OLD.credential_recovery_required)
        AND ((receipt.operation = 'unblock' AND NEW.status = 'active'
            AND audit.event #>> '{data,attributes,reason}' = 'access_unblock')
          OR (receipt.operation = 'revoke' AND NEW.status = 'blocked'
            AND audit.event #>> '{data,attributes,reason}' = 'access_block')))
      OR
      (receipt.operation = 'unblock' AND audit.event_type = 'ai.kilo.uts.subject.unblocked'
        AND audit.event #>> '{data,attributes,reason}' = 'access_unblock'
        AND receipt.source_version = NEW.status_version AND NOT NEW.credential_recovery_required
        AND NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before
        AND NEW.status = 'active' AND (OLD.status = 'active' OR (
          OLD.blocked_at <= now() - interval '60 seconds' AND EXISTS (SELECT 1 FROM uts.revocations
            WHERE kind = 'unblocked_account' AND subject_id = NEW.id AND revoked_at = now()))))
      OR (receipt.operation = 'revoke' AND audit.event_type = 'ai.kilo.uts.subject.revoked'
        AND ((audit.event #>> '{data,attributes,reason}' = 'access_block'
          AND receipt.source_version >= OLD.status_version
          AND NEW.status_version IN (OLD.status_version, receipt.source_version)
          AND ((OLD.status, OLD.blocked_at) IS NOT DISTINCT FROM (NEW.status, NEW.blocked_at)
            OR (NEW.status = 'blocked' AND NEW.blocked_at = now()
              AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
                AND subject_id = NEW.id AND revoked_at = now())
              AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'subject'
                AND subject_id = NEW.id AND revoked_at = now()))))
          OR ((NEW.status, NEW.blocked_at, NEW.status_version)
            IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.status_version)
            AND audit.event #>> '{data,attributes,reason}' IN ('account_deleted', 'account_reset', 'account_recovery', 'ssf_signal'))))
      OR ((receipt.operation = 'credential_removal_sync' AND audit.event_type = 'ai.kilo.uts.credential_removal.synced'
          OR receipt.operation = 'credential_reset_sync' AND audit.event_type = 'ai.kilo.uts.credential_reset.synced'
          OR receipt.operation = 'workos_relink_sync' AND audit.event_type = 'ai.kilo.uts.workos_relink.synced'
          OR receipt.operation = 'email_sync' AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked')
        AND NEW.status_version = OLD.status_version AND (
          (NEW.status, NEW.blocked_at, NEW.credential_recovery_required)
            IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.credential_recovery_required)
          OR (NEW.status = 'blocked' AND NEW.credential_recovery_required AND receipt.credential_recovery_required
            AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true'
            AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
              AND subject_id = NEW.id AND revoked_at = now()))))
      OR (receipt.operation = 'end_device_sessions' AND audit.event_type = 'ai.kilo.uts.device_sessions.ended'
        AND audit.event #>> '{data,attributes,reason}' = 'ssf_signal'
        AND NEW.status_version = OLD.status_version
        AND (NEW.status, NEW.blocked_at, NEW.credential_recovery_required)
          IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.credential_recovery_required))
    ) AND (NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before OR EXISTS (
      SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = NEW.id AND revoked_at = now()
        AND revoked_before = NEW.revoked_before))
  ) AND NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    JOIN uts.revocations AS feed ON feed.kind = 'subject' AND feed.subject_id = NEW.id
      AND feed.revoked_at = now() AND feed.revoked_before = NEW.revoked_before
    WHERE audit.account_id = NEW.id AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id()
      AND audit.event_type = 'ai.kilo.uts.backchannel_logout.applied'
      AND audit.event #>> '{data,attributes,scope}' = 'user'
      AND NEW.revoked_before IS NOT NULL
      AND (OLD.revoked_before IS NULL OR NEW.revoked_before > OLD.revoked_before)
      AND (NEW.status, NEW.blocked_at, NEW.status_version, NEW.credential_recovery_required)
        IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.status_version, OLD.credential_recovery_required)
  ) THEN
    RAISE EXCEPTION 'account status or revocation fence requires its authority operation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

-- A committed hold whose effect left an active account with no method at all must quarantine the
-- account atomically, so the hold can commit instead of refusing forever. Committing it while the
-- account is active, or remains unquarantined, still fails closed, and a recovery commit must
-- persist a non-empty feed for retried calls to republish.
CREATE OR REPLACE FUNCTION uts.guard_hold_progress() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  last_committed bigint;
  recovery_commit boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    recovery_commit := NEW.state = 'committed' AND OLD.state = 'prepared'
      AND OLD.saved_status IS NOT DISTINCT FROM 'active'
      AND EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND account.status = 'blocked' AND account.blocked_at IS NOT NULL
        AND account.credential_recovery_required
        AND account.credential_import_version IS NOT NULL)
      AND EXISTS (SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
        AND effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
      AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.subject
        UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.subject);
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM uts.lock_subject(NEW.subject);
    SELECT max(last_version) INTO last_committed FROM uts.authority_holds
      WHERE subject = NEW.subject AND state = 'committed';
    IF NEW.state <> 'prepared' OR NEW.subject ~ '^uts_' OR NEW.last_version - NEW.predecessor_version > 64
      OR EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject
        AND greatest(status_version, email_version, credential_import_version) > NEW.predecessor_version)
      OR last_committed > NEW.predecessor_version
      OR (last_committed < NEW.predecessor_version AND NOT EXISTS (
        SELECT 1 FROM uts.accounts WHERE id = NEW.subject
          AND credential_import_version = NEW.predecessor_version))
    THEN
      RAISE EXCEPTION 'invalid authority hold predecessor or initial state' USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.state <> 'prepared' OR (
    NEW.state <> 'prepared' AND (NEW.resolved_at IS DISTINCT FROM now()
      OR NEW.applied_count <> OLD.applied_count
      OR NEW.saved_status IS NOT NULL OR NEW.saved_blocked_at IS NOT NULL
      OR (NEW.state = 'committed' AND NEW.applied_count <> NEW.last_version - NEW.predecessor_version)
      OR (NEW.state = 'aborted' AND NEW.applied_count <> 0)
      OR EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND (account.status, account.blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at)
        AND NOT (NEW.state = 'committed' AND OLD.saved_status = 'active'
          AND account.status = 'blocked' AND account.blocked_at IS NOT NULL
          AND account.credential_recovery_required
          AND account.credential_import_version IS NOT NULL
          AND EXISTS (SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
            AND effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
          AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.subject
            UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.subject)))
      OR (NEW.state = 'committed' AND OLD.saved_status = 'active'
        AND EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject AND credential_import_version IS NOT NULL)
        AND EXISTS (SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
          AND effect_kind IN ('email', 'credential-removal', 'credential-reset', 'workos-relink'))
        AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.subject
          UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.subject)
        AND NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject
          AND status = 'blocked' AND blocked_at IS NOT NULL
          AND credential_recovery_required)))
  ) OR (NEW.state = 'prepared' AND (
    (NEW.applied_count <> OLD.applied_count AND (NEW.applied_count <> OLD.applied_count + 1 OR NOT EXISTS (
      SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
        AND position = NEW.applied_count AND settled_result IS NOT NULL)))
    OR ((NEW.saved_status, NEW.saved_blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at)
      AND NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND (account.status, account.blocked_at) IS NOT DISTINCT FROM (NEW.saved_status, NEW.saved_blocked_at)))
  ))
  OR (recovery_commit IS DISTINCT FROM (NEW.recovery_feed_entries IS NOT NULL))
  OR (recovery_commit AND NOT (
    jsonb_typeof(NEW.recovery_feed_entries) = 'array'
    AND NEW.recovery_feed_entries <> '[]'::jsonb)) THEN
    RAISE EXCEPTION 'invalid authority hold transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
