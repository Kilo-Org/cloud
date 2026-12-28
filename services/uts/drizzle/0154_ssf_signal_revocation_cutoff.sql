SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- An OpenID Shared Signals Framework session/trust-lowering event ends device sessions with
-- reason `ssf_signal` and advances the subject revocation cutoff in the same transaction. It is
-- admitted under the same evidence as the other cutoff writers: every other account status column
-- is unchanged, the cutoff advances, and the transaction holds both the matching `subject`
-- revocation row and the operation's audit event.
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
