SET LOCAL ROLE uts_owner;
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_progress() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM uts.lock_subject(NEW.subject);
    IF NEW.state <> 'prepared' OR NEW.subject ~ '^uts_' OR NEW.last_version - NEW.predecessor_version > 64
      OR EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject
        AND greatest(status_version, email_version, credential_import_version) > NEW.predecessor_version)
      OR coalesce((SELECT max(last_version) FROM uts.authority_holds
        WHERE subject = NEW.subject AND state = 'committed'), NEW.predecessor_version) <> NEW.predecessor_version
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
        AND (account.status, account.blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at))
      OR (NEW.state = 'committed' AND OLD.saved_status = 'active'
        AND EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject AND credential_import_version IS NOT NULL)
        AND EXISTS (SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
          AND effect_kind IN ('email', 'credential-removal'))
        AND NOT EXISTS (SELECT 1 FROM uts.sign_in_methods WHERE account_id = NEW.subject
          UNION ALL SELECT 1 FROM uts.passkey_credentials WHERE account_id = NEW.subject))
    )
  ) OR (NEW.state = 'prepared' AND (
    (NEW.applied_count <> OLD.applied_count AND (NEW.applied_count <> OLD.applied_count + 1 OR NOT EXISTS (
      SELECT 1 FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id
        AND position = NEW.applied_count AND settled_result IS NOT NULL)))
    OR ((NEW.saved_status, NEW.saved_blocked_at) IS DISTINCT FROM (OLD.saved_status, OLD.saved_blocked_at)
      AND NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = NEW.subject
        AND (account.status, account.blocked_at) IS NOT DISTINCT FROM (NEW.saved_status, NEW.saved_blocked_at)))
  )) THEN
    RAISE EXCEPTION 'invalid authority hold transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER authority_holds_guard_progress BEFORE INSERT OR UPDATE ON uts.authority_holds
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_hold_progress();
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_lifecycle_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.account_id = NEW.subject AND audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.event_type = 'ai.kilo.uts.authority_hold.' || NEW.state
      AND audit.event #>> '{data,attributes,intentId}' = NEW.intent_id::text
      AND audit.event #>> '{data,attributes,sourceVersion}' = NEW.last_version::text)
    OR (TG_OP = 'INSERT' AND (
      (SELECT count(*) FROM uts.authority_hold_effects WHERE intent_id = NEW.intent_id)
        <> NEW.last_version - NEW.predecessor_version
      OR EXISTS (SELECT 1 FROM uts.accounts AS account JOIN uts.authority_holds AS hold ON hold.intent_id = NEW.intent_id
        WHERE account.id = NEW.subject AND hold.state = 'prepared' AND
          (hold.saved_status IS NULL OR account.status <> 'blocked'
            OR (hold.saved_blocked_at IS NOT NULL AND account.blocked_at <> hold.saved_blocked_at)))))
  THEN
    RAISE EXCEPTION 'authority hold requires its account mask, effect plan and audit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authority_holds_guard_prepare AFTER INSERT ON uts.authority_holds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_hold_lifecycle_evidence();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authority_holds_guard_resolve AFTER UPDATE ON uts.authority_holds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.state <> NEW.state)
EXECUTE FUNCTION uts.guard_hold_lifecycle_evidence();
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_saved_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect
    JOIN uts.subject_operations AS receipt USING (operation_id)
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id()
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE effect.intent_id = NEW.intent_id AND effect.position = OLD.applied_count + 1
      AND effect.settled_result IS NOT NULL AND receipt.target = NEW.subject AND receipt.created_at = now()
      AND ((NEW.saved_status = 'active' AND receipt.operation = 'unblock'
          AND audit.event_type = 'ai.kilo.uts.subject.unblocked')
        OR (NEW.saved_status = 'blocked' AND receipt.operation = 'revoke'
          AND audit.event_type = 'ai.kilo.uts.subject.revoked'
          AND audit.event #>> '{data,attributes,reason}' = 'access_block')
        OR (NEW.saved_status = 'blocked' AND receipt.credential_recovery_required
          AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true'
          AND ((receipt.operation = 'credential_removal_sync'
                AND audit.event_type = 'ai.kilo.uts.credential_removal.synced')
            OR (receipt.operation = 'email_sync'
                AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'))))
  ) THEN
    RAISE EXCEPTION 'a held account status can change only through its next authority effect' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authority_holds_guard_saved_status AFTER UPDATE ON uts.authority_holds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND NEW.state = 'prepared' AND OLD.saved_status IS NOT NULL
  AND (OLD.saved_status, OLD.saved_blocked_at) IS DISTINCT FROM (NEW.saved_status, NEW.saved_blocked_at))
EXECUTE FUNCTION uts.guard_hold_saved_status();
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_effect_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  hold uts.authority_holds%ROWTYPE;
BEGIN
  SELECT * INTO STRICT hold FROM uts.authority_holds WHERE intent_id = NEW.intent_id FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    IF hold.state <> 'prepared' OR hold.created_at <> now()
      OR NEW.position > hold.last_version - hold.predecessor_version
      OR NEW.effect_kind NOT IN ('email', 'membership', 'credential-removal', 'revoke', 'unblock',
        'end-browser-sessions', 'end-device-sessions', 'revoke-api-credentials')
      OR (NEW.effect_kind = 'membership' AND NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = hold.subject))
      OR EXISTS (SELECT 1 FROM uts.subject_operations WHERE operation_id = NEW.operation_id)
    THEN
      RAISE EXCEPTION 'invalid authority hold effect plan' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.settled_result IS DISTINCT FROM OLD.settled_result THEN
    IF hold.state = 'committed' AND hold.resolved_at = now()
      AND OLD.settled_result IS NOT NULL AND NEW.settled_result = OLD.settled_result - 'feed_entries'
    THEN
      RETURN NEW;
    END IF;
    IF hold.state <> 'prepared' OR NEW.position <> hold.applied_count + 1 OR OLD.settled_result IS NOT NULL
      OR (NEW.settled_result ->> 'outcome' IN ('applied', 'already_applied', 'no_subject', 'refused')) IS NOT TRUE
    THEN
      RAISE EXCEPTION 'authority hold effect is not due' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER authority_hold_effects_guard_order BEFORE INSERT OR UPDATE ON uts.authority_hold_effects
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_hold_effect_order();
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_settlement_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  hold uts.authority_holds%ROWTYPE;
BEGIN
  SELECT * INTO STRICT hold FROM uts.authority_holds WHERE intent_id = NEW.intent_id;
  IF hold.applied_count < NEW.position OR NOT (
    EXISTS (SELECT 1 FROM uts.subject_operations AS receipt WHERE receipt.operation_id = NEW.operation_id
      AND receipt.target = hold.subject AND receipt.created_at = now()
      AND receipt.source_version = hold.predecessor_version + NEW.position
      AND receipt.operation::text = CASE NEW.effect_kind WHEN 'email' THEN 'email_sync'
        WHEN 'membership' THEN 'membership_sync' WHEN 'credential-removal' THEN 'credential_removal_sync'
        ELSE replace(NEW.effect_kind, '-', '_') END
      AND receipt.feed_entries = NEW.settled_result -> 'feed_entries'
      AND (NEW.settled_result ->> 'outcome' <> 'no_subject' OR (NEW.effect_kind <> 'membership'
        AND NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = hold.subject)))
      AND (NEW.settled_result ->> 'outcome' <> 'refused' OR
        (NEW.settled_result ->> 'error' = 'credential_recovery_required' AND receipt.credential_recovery_required)))
    OR (NEW.effect_kind = 'unblock' AND NEW.settled_result ->> 'outcome' = 'refused' AND (
      (NEW.settled_result ->> 'error' = 'credential_recovery_required' AND EXISTS (
        SELECT 1 FROM uts.accounts WHERE id = hold.subject AND credential_recovery_required))
      OR (NEW.settled_result ->> 'error' = 'account_deleted' AND EXISTS (
        SELECT 1 FROM uts.subject_tombstones WHERE subject = hold.subject AND reason = 'account_deleted'))))
  ) THEN
    RAISE EXCEPTION 'authority hold effect requires its exact subject operation and count' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authority_hold_effects_guard_settlement AFTER UPDATE ON uts.authority_hold_effects
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.settled_result IS NULL AND NEW.settled_result IS NOT NULL)
EXECUTE FUNCTION uts.guard_hold_settlement_evidence();
--> statement-breakpoint

CREATE FUNCTION uts.guard_account_status_operation() RETURNS trigger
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
            AND audit.event #>> '{data,attributes,reason}' IN ('account_deleted', 'account_reset', 'account_recovery'))))
      OR ((receipt.operation = 'credential_removal_sync' AND audit.event_type = 'ai.kilo.uts.credential_removal.synced'
          OR receipt.operation = 'email_sync' AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked')
        AND NEW.status_version = OLD.status_version AND (
          (NEW.status, NEW.blocked_at, NEW.credential_recovery_required)
            IS NOT DISTINCT FROM (OLD.status, OLD.blocked_at, OLD.credential_recovery_required)
          OR (NEW.status = 'blocked' AND NEW.credential_recovery_required AND receipt.credential_recovery_required
            AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true'
            AND EXISTS (SELECT 1 FROM uts.revocations WHERE kind = 'blocked_account'
              AND subject_id = NEW.id AND revoked_at = now()))))
    ) AND (NEW.revoked_before IS NOT DISTINCT FROM OLD.revoked_before OR EXISTS (
      SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = NEW.id AND revoked_at = now()
        AND revoked_before = NEW.revoked_before))
  ) THEN
    RAISE EXCEPTION 'account status or revocation fence requires its authority operation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER accounts_guard_status_operation AFTER UPDATE ON uts.accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND
  (OLD.status, OLD.blocked_at, OLD.status_version, OLD.revoked_before, OLD.credential_recovery_required)
    IS DISTINCT FROM (NEW.status, NEW.blocked_at, NEW.status_version, NEW.revoked_before, NEW.credential_recovery_required))
EXECUTE FUNCTION uts.guard_account_status_operation();
--> statement-breakpoint

CREATE FUNCTION uts.guard_account_erasure_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone
    JOIN uts.subject_operations AS receipt USING (operation_id, operation, source_version)
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.subject.revoked'
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      AND audit.event #>> '{data,attributes,reason}' = 'account_deleted'
    WHERE tombstone.subject = OLD.id AND receipt.target = OLD.id AND receipt.operation = 'revoke'
      AND tombstone.reason = 'account_deleted' AND tombstone.created_at = now() AND receipt.created_at = now()
  ) THEN
    RAISE EXCEPTION 'account erasure requires its deletion operation receipt and audit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER accounts_guard_erasure_evidence AFTER DELETE ON uts.accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_account_erasure_evidence();
--> statement-breakpoint

CREATE FUNCTION uts.guard_authorization_code_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at < now() - interval '1 hour' OR (OLD.status = 'issued' AND (
    EXISTS (SELECT 1 FROM uts.revocations
      WHERE kind = 'subject' AND subject_id = OLD.account_id AND revoked_at = now())
    OR (OLD.amr && ARRAY['email_link', 'email_code']::uts.auth_method[] AND EXISTS (
      SELECT 1 FROM uts.subject_operations AS receipt
      JOIN uts.accounts AS account ON account.id = receipt.target AND account.email_version = receipt.source_version
      JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
        AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      WHERE receipt.target = OLD.account_id AND receipt.operation = 'email_sync' AND receipt.created_at = now()
        AND (EXISTS (SELECT 1 FROM uts.audit_events AS mailbox
          WHERE mailbox.account_id = receipt.target AND mailbox.created_at = now() AND mailbox.txid = pg_current_xact_id()
            AND mailbox.event_type = 'ai.kilo.uts.primary_email.synced'
            AND mailbox.event #>> '{data,attributes,operationId}' = receipt.operation_id::text)
          OR (EXISTS (SELECT 1 FROM uts.pending_mailbox_moves AS pending WHERE pending.subject = account.id
            AND pending.primary_email = account.primary_email AND pending.source_version = receipt.source_version)
            AND (EXISTS (SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
              WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = receipt.target)
              OR EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
                WHERE effect.operation_id = receipt.operation_id AND effect.effect_kind = 'email'
                  AND effect.settled_result IS NOT NULL AND hold.subject = receipt.target))))
    ))
  )) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'OAuth row remains live or within its replay window' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
DROP TRIGGER authorization_codes_keep_replay_window ON uts.authorization_codes;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authorization_codes_keep_replay_window AFTER DELETE ON uts.authorization_codes
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_authorization_code_delete();
--> statement-breakpoint

CREATE FUNCTION uts.guard_pending_mailbox_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.source_version <= OLD.source_version THEN
    RAISE EXCEPTION 'pending mailbox change requires a strictly newer version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pending_mailbox_moves_guard_version BEFORE UPDATE ON uts.pending_mailbox_moves
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_pending_mailbox_version();
--> statement-breakpoint

CREATE FUNCTION uts.guard_subject_tombstone_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.operation_id = NEW.operation_id AND receipt.target = NEW.subject AND receipt.created_at = now()
      AND receipt.operation = NEW.operation AND receipt.source_version = NEW.source_version
      AND (audit.event #>> '{data,attributes,reason}') IS NOT DISTINCT FROM NEW.reason
      AND (audit.event_type = 'ai.kilo.uts.subject.tombstoned'
        OR (NEW.reason = 'account_deleted' AND audit.event_type = 'ai.kilo.uts.subject.revoked'))
  ) OR EXISTS (SELECT 1 FROM uts.accounts WHERE id = NEW.subject) THEN
    RAISE EXCEPTION 'subject tombstone requires its authority operation receipt and audit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER subject_tombstones_guard_evidence AFTER INSERT ON uts.subject_tombstones
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_subject_tombstone_evidence();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.guard_membership_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.event_version < OLD.event_version OR (NEW.event_version = OLD.event_version AND
    (NEW.role, NEW.status, NEW.removed_at) IS DISTINCT FROM (OLD.role, OLD.status, OLD.removed_at))
  THEN
    RAISE EXCEPTION 'membership change requires a strictly newer version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER org_memberships_guard_version ON uts.org_memberships;
--> statement-breakpoint
CREATE TRIGGER org_memberships_guard_version BEFORE UPDATE ON uts.org_memberships
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_membership_version();
--> statement-breakpoint

CREATE FUNCTION uts.guard_membership_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'active' AND (
    -- The bot INSERT policy already restricts these bindings and their initial member role/version.
    NEW.account_id ~ '^bot-(ci|internal)-' OR EXISTS (
      SELECT 1 FROM uts.accounts AS account JOIN uts.audit_events AS audit ON audit.account_id = account.id
      WHERE account.id = NEW.account_id AND account.imported_at = now()
        AND account.credential_import_version = NEW.event_version AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.account.imported'
        AND lower(audit.event #>> '{data,attributes,ssoOrganization}') = NEW.org_id::text
        AND audit.event #>> '{data,attributes,sourceVersion}' = NEW.event_version::text))
  THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM uts.subject_operations AS receipt JOIN uts.audit_events AS audit
    ON audit.account_id = receipt.target AND audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.event_type = 'ai.kilo.uts.org_member.synced'
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      AND lower(audit.event #>> '{data,attributes,org}') = NEW.org_id::text
      AND (audit.event #>> '{data,attributes,removed}') = (NEW.status = 'removed')::text
      AND (NEW.status = 'removed' OR audit.event #>> '{data,attributes,role}' = NEW.role::text)
    WHERE receipt.target = NEW.account_id AND receipt.operation = 'membership_sync'
      AND receipt.created_at = now() AND receipt.source_version = NEW.event_version
  ) THEN
    RAISE EXCEPTION 'membership change requires its authority operation receipt and audit' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER org_memberships_guard_insert AFTER INSERT ON uts.org_memberships
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_membership_evidence();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER org_memberships_guard_update AFTER UPDATE ON uts.org_memberships
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.event_version <> NEW.event_version)
EXECUTE FUNCTION uts.guard_membership_evidence();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.check_sandbox_end_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'ended' THEN
    RAISE EXCEPTION 'sandbox grants may only transition from active to ended'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_end_transition';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.check_sandbox_end_audited() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id() AND audit.account_id = NEW.account_id
      AND ((audit.event_type = 'ai.kilo.uts.grant.revoked'
        AND audit.event #>> '{data,attributes,grantId}' = NEW.id::text
        AND audit.event #>> '{data,attributes,reason}' = 'sandbox_ended'
        AND EXISTS (SELECT 1 FROM uts.retired_sandbox_sessions AS retired
          WHERE (retired.sandbox_session_id, retired.authorization_id, retired.allocation_id)
            = (NEW.sandbox_session_id, NEW.authorization_id, NEW.allocation_id)))
        OR EXISTS (SELECT 1 FROM uts.subject_operations AS receipt
          WHERE receipt.target = NEW.account_id AND receipt.created_at = now()
            AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
            AND ((EXISTS (SELECT 1 FROM uts.revocations
              WHERE kind = 'subject' AND subject_id = NEW.account_id AND revoked_at = now()) AND (
                (receipt.operation = 'revoke' AND audit.event_type = 'ai.kilo.uts.subject.revoked')
                OR (receipt.operation = 'credential_removal_sync' AND audit.event_type = 'ai.kilo.uts.credential_removal.synced')
                OR (receipt.operation = 'email_sync' AND audit.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
                  AND receipt.credential_recovery_required AND audit.event #>> '{data,attributes,recoveryRequired}' = 'true')))
              OR (receipt.operation = 'membership_sync' AND audit.event_type = 'ai.kilo.uts.org_member.synced'
                AND audit.event #>> '{data,attributes,removed}' = 'true'
                AND lower(audit.event #>> '{data,attributes,org}') = NEW.org_id::text
                AND EXISTS (SELECT 1 FROM uts.org_memberships WHERE account_id = NEW.account_id
                  AND org_id = NEW.org_id AND status = 'removed' AND event_version = receipt.source_version
                  AND removed_at = now()))))))
  THEN
    RAISE EXCEPTION 'sandbox end requires its retirement or authority evidence'
      USING ERRCODE = '23514', CONSTRAINT = 'sandbox_end_audited';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE FUNCTION uts.guard_notice_finish() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.delivery = 'pending' THEN
    IF NEW.next_attempt_at IS DISTINCT FROM
      now() + (CASE OLD.rounds WHEN 1 THEN interval '1 minute' ELSE interval '5 minutes' END)
    THEN
      RAISE EXCEPTION 'notice retry requires the next delivery window' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF (OLD.delivery <> 'sending' AND NOT (OLD.delivery = 'pending' AND OLD.next_attempt_at <= now()
    AND OLD.created_at < now() - interval '24 hours'))
    OR (NEW.delivery = 'delivered') <> EXISTS (SELECT 1 FROM uts.notice_attempts
      WHERE notice_id = OLD.id AND outcome = 'sent')
    OR coalesce(NEW.delivered_at, NEW.failed_at) IS DISTINCT FROM now()
  THEN
    RAISE EXCEPTION 'notice finalization requires a delivery claim or expiry and matching attempts' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notices_guard_finish BEFORE UPDATE OF delivery ON uts.notices
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.delivery IN ('pending', 'delivered', 'failed'))
EXECUTE FUNCTION uts.guard_notice_finish();
--> statement-breakpoint

CREATE FUNCTION uts.guard_notice_attempt_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM uts.notices WHERE id = NEW.notice_id AND delivery = 'sending' AND rounds = NEW.round FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'notice attempt requires the current delivery claim' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER notice_attempts_guard_claim BEFORE INSERT ON uts.notice_attempts
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_notice_attempt_claim();
--> statement-breakpoint

CREATE FUNCTION uts.guard_notice_attempt_completion() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.notices WHERE id = NEW.notice_id AND delivery = 'sending' AND rounds = NEW.round) THEN
    RAISE EXCEPTION 'notice attempt must finish its claimed round' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER notice_attempts_guard_completion AFTER INSERT ON uts.notice_attempts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_notice_attempt_completion();
--> statement-breakpoint

CREATE FUNCTION uts.guard_operator_key_revocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'signing-key revocations require the operator role' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
CREATE TRIGGER revocations_guard_operator_key BEFORE INSERT OR UPDATE ON uts.revocations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.kind = 'kid')
EXECUTE FUNCTION uts.guard_operator_key_revocation();
--> statement-breakpoint

CREATE FUNCTION uts.guard_unblock_feed_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.feed_expires_at <> now() + interval '20 minutes' OR NOT EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.accounts AS account ON account.id = receipt.target AND account.status_version = receipt.source_version
    JOIN uts.audit_events AS audit ON audit.account_id = receipt.target AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.subject.unblocked'
      AND audit.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      AND audit.event #>> '{data,attributes,reason}' = 'access_unblock'
    WHERE receipt.target = NEW.subject_id AND receipt.operation = 'unblock' AND receipt.created_at = now()
      AND (account.status = 'active' OR EXISTS (
        SELECT 1 FROM uts.authority_holds AS hold JOIN uts.authority_hold_effects AS effect USING (intent_id)
        WHERE hold.subject = account.id AND hold.state = 'prepared' AND hold.saved_status = 'active'
          AND effect.operation_id = receipt.operation_id AND effect.settled_result IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'unblock feed requires its account authority operation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER revocations_guard_unblock AFTER INSERT OR UPDATE ON uts.revocations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.kind = 'unblocked_account')
EXECUTE FUNCTION uts.guard_unblock_feed_evidence();
--> statement-breakpoint

CREATE FUNCTION uts.guard_sign_in_history_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  source_device bytea;
  source_network text := uts.network_key(NEW.client_ip, NEW.asn);
  device_is_new boolean;
  network_is_new boolean;
BEGIN
  IF NEW.session_kind = 'browser' THEN
    SELECT session.device_key_hash INTO source_device FROM uts.browser_sessions AS session
    JOIN uts.audit_events AS audit ON audit.account_id = session.account_id AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.session.created'
      AND audit.event #>> '{data,attributes,sessionId}' = session.id::text
      AND audit.event #>> '{data,outcome}' = 'success'
    WHERE session.id = NEW.browser_session_id AND session.account_id = NEW.account_id
      AND session.created_at = now() AND session.token_hash IS NOT NULL AND NEW.platform IS NULL
      AND (NEW.amr, NEW.device_label, NEW.client_ip, NEW.asn, NEW.country, NEW.city) IS NOT DISTINCT FROM
        (session.amr, nullif(left(session.user_agent, 128), ''), session.client_ip, session.asn, session.country, session.city);
  ELSE
    SELECT grant_row.dpop_jkt INTO source_device FROM uts.device_sessions AS session
    JOIN uts.refresh_grants AS grant_row ON grant_row.device_session_id = session.id
      AND grant_row.account_id = session.account_id AND grant_row.parent_grant_id IS NULL AND grant_row.created_at = now()
    JOIN uts.audit_events AS audit ON audit.account_id = session.account_id AND audit.created_at = now()
      AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.grant.created'
      AND audit.event #>> '{data,attributes,grantId}' = grant_row.id::text
      AND audit.event #>> '{data,outcome}' = 'success'
    WHERE session.id = NEW.device_session_id AND session.account_id = NEW.account_id AND session.created_at = now()
      AND (NEW.amr, NEW.device_label, NEW.platform, NEW.client_ip, NEW.asn, NEW.country, NEW.city) IS NOT DISTINCT FROM
        (session.amr, session.device_label, session.platform, session.client_ip, session.asn, session.country, session.city);
  END IF;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM uts.sign_ins AS history WHERE history.account_id = NEW.account_id AND history.id <> NEW.id
      AND (history.browser_session_id = NEW.browser_session_id OR history.device_session_id = NEW.device_session_id)
  ) THEN
    RAISE EXCEPTION 'sign-in history requires a matching new audited session' USING ERRCODE = '23514';
  END IF;

  device_is_new := source_device IS NULL OR (SELECT known.first_seen_at = now() FROM uts.known_devices AS known
    WHERE known.account_id = NEW.account_id AND known.device_key = source_device AND known.last_seen_at = now());
  network_is_new := source_network IS NOT NULL AND (SELECT known.first_seen_at = now() FROM uts.known_networks AS known
    WHERE known.account_id = NEW.account_id AND known.network_key = source_network AND known.last_seen_at = now());
  IF (NEW.new_device, NEW.new_network) IS DISTINCT FROM (device_is_new, network_is_new) THEN
    RAISE EXCEPTION 'sign-in history must preserve device and network novelty' USING ERRCODE = '23514';
  END IF;
  IF NEW.notice_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM uts.notices AS notice WHERE notice.id = NEW.notice_id AND notice.account_id = NEW.account_id
      AND notice.created_at = now() AND notice.kind = 'new_device_network'
  ) THEN
    RAISE EXCEPTION 'sign-in history requires its own new-device notice' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_ins_guard_source AFTER INSERT ON uts.sign_ins
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_sign_in_history_source();
--> statement-breakpoint

CREATE FUNCTION uts.guard_known_sign_in_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  observed boolean;
BEGIN
  IF TG_TABLE_NAME = 'known_devices' THEN
    SELECT EXISTS (
      SELECT 1 FROM uts.sign_ins AS history
      LEFT JOIN uts.browser_sessions AS browser ON browser.id = history.browser_session_id
      LEFT JOIN uts.refresh_grants AS grant_row ON grant_row.device_session_id = history.device_session_id
        AND grant_row.account_id = history.account_id AND grant_row.parent_grant_id IS NULL AND grant_row.created_at = now()
      WHERE history.account_id = NEW.account_id AND history.signed_in_at = now()
        AND NEW.device_key = coalesce(browser.device_key_hash, grant_row.dpop_jkt)
    ) INTO observed;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM uts.sign_ins AS history WHERE history.account_id = NEW.account_id AND history.signed_in_at = now()
        AND NEW.network_key = uts.network_key(history.client_ip, history.asn)
    ) INTO observed;
  END IF;
  IF NOT observed THEN
    RAISE EXCEPTION 'known device or network requires its matching current sign-in' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER known_devices_guard_source AFTER INSERT OR UPDATE ON uts.known_devices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_known_sign_in_source();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER known_networks_guard_source AFTER INSERT OR UPDATE ON uts.known_networks
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_known_sign_in_source();
--> statement-breakpoint

CREATE FUNCTION uts.guard_security_notice_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (CASE NEW.kind
    WHEN 'new_device_network' THEN EXISTS (
      SELECT 1 FROM uts.sign_ins AS history
      LEFT JOIN uts.device_sessions AS device ON device.id = history.device_session_id
      WHERE history.notice_id = NEW.id AND history.account_id = NEW.account_id AND history.signed_in_at = now()
        AND NEW.details = jsonb_strip_nulls(jsonb_build_object(
          'sessionKind', history.session_kind, 'deviceKind', coalesce(device.client_class::text, 'browser'),
          'country', history.country, 'city', history.city, 'methods', history.amr)))
    WHEN 'sign_in_method_changed' THEN EXISTS (
      SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.event_id = NEW.audit_event_id AND audit.account_id = NEW.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND (
          (audit.event_type = 'ai.kilo.uts.credential_removal.synced'
            AND audit.event #>> '{data,attributes,removed}' = 'true'
            AND NEW.details = jsonb_build_object('method', audit.event #>> '{data,attributes,method}', 'change', 'removed')
            AND EXISTS (SELECT 1 FROM uts.subject_operations AS receipt
              WHERE receipt.operation_id::text = audit.event #>> '{data,attributes,operationId}'
                AND receipt.target = NEW.account_id AND receipt.operation = 'credential_removal_sync'
                AND receipt.created_at = now()))
          OR (audit.event_type = 'ai.kilo.uts.sign_in_method.linked'
            AND NEW.details = jsonb_build_object('change', 'added', 'provider', audit.event #>> '{data,attributes,provider}')
            AND EXISTS (SELECT 1 FROM uts.sign_in_methods AS method WHERE method.account_id = NEW.account_id
              AND method.id::text = audit.event #>> '{data,attributes,methodId}'
              AND method.provider::text = NEW.details ->> 'provider' AND method.added_at = now()))
          OR (audit.event_type = 'ai.kilo.uts.passkey.registered'
            AND NEW.details = jsonb_build_object('change', 'passkey_added', 'passkeyId', audit.event #>> '{data,attributes,passkeyId}')
            AND EXISTS (SELECT 1 FROM uts.passkey_credentials AS key WHERE key.account_id = NEW.account_id
              AND key.id::text = NEW.details ->> 'passkeyId' AND key.added_at = now()))))
    WHEN 'device_sign_in_approved' THEN EXISTS (
      SELECT 1 FROM uts.audit_events AS audit JOIN uts.device_codes AS code
        ON code.id::text = audit.event #>> '{data,attributes,deviceCodeId}' AND code.account_id = NEW.account_id
      WHERE audit.event_id = NEW.audit_event_id AND audit.account_id = NEW.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.device_code.approved'
        AND code.approved_at = now() AND code.status = 'approved'
        AND NEW.details = jsonb_strip_nulls(jsonb_build_object('clientId', code.client_id,
          'country', code.country, 'city', code.city)))
    WHEN 'credential_created' THEN EXISTS (
      SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.event_id = NEW.audit_event_id AND audit.account_id = NEW.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND (
          (audit.event_type = 'ai.kilo.uts.pat.created' AND EXISTS (
            SELECT 1 FROM uts.personal_access_tokens AS pat WHERE pat.account_id = NEW.account_id
              AND pat.id::text = audit.event #>> '{data,attributes,patId}' AND pat.created_at = now()
              AND NEW.details = jsonb_build_object('credential', 'pat', 'patId', pat.id, 'scope', pat.scope)))
          OR (audit.event_type = 'ai.kilo.uts.bot_key.created' AND EXISTS (
            SELECT 1 FROM uts.org_bot_keys AS key WHERE key.created_by = NEW.account_id
              AND key.id::text = audit.event #>> '{data,attributes,botKeyId}' AND key.created_at = now()
              AND NEW.details = jsonb_build_object('credential', 'bot_key', 'botKeyId', key.id, 'org', key.org_id)))))
    WHEN 'sign_in_code_stopped' THEN EXISTS (
      SELECT 1 FROM uts.audit_events AS audit
      WHERE audit.event_id = NEW.audit_event_id AND audit.account_id = NEW.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.sign_in_code.stopped'
        AND NEW.details = jsonb_build_object('reason', audit.event #>> '{data,attributes,reason}'))
    WHEN 'third_party_client_approved' THEN EXISTS (
      SELECT 1 FROM uts.audit_events AS audit JOIN uts.third_party_consents AS consent
        ON consent.id::text = audit.event #>> '{data,attributes,consentId}' AND consent.account_id = NEW.account_id
      WHERE audit.event_id = NEW.audit_event_id AND audit.account_id = NEW.account_id AND audit.created_at = now()
        AND audit.txid = pg_current_xact_id() AND audit.event_type = 'ai.kilo.uts.consent.granted'
        AND consent.granted_at = now()
        AND NEW.details = jsonb_build_object('clientId', audit.event #>> '{data,attributes,clientId}'))
    WHEN 'bot_key_flagged' THEN EXISTS (
      SELECT 1 FROM uts.org_memberships AS member
      WHERE member.account_id = NEW.account_id AND member.status = 'active' AND member.role IN ('owner', 'admin')
        AND member.org_id::text = lower(NEW.details ->> 'org')
        AND (SELECT count(*) FROM uts.org_bot_keys AS key JOIN uts.audit_events AS audit
          ON audit.created_at = now() AND audit.txid = pg_current_xact_id()
            AND audit.event_type = 'ai.kilo.uts.bot_key.flagged'
            AND audit.event #>> '{data,attributes,botKeyId}' = key.id::text
            AND audit.event #>> '{data,attributes,stopsAt}' = NEW.details ->> 'stopsAt'
          WHERE key.org_id = member.org_id AND key.status = 'flagged' AND key.flagged_at = now()
        )::text = NEW.details ->> 'flaggedKeys' AND NEW.details ->> 'flaggedKeys' <> '0')
    ELSE false
  END) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'security notice requires its matching security event' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER notices_guard_source AFTER INSERT ON uts.notices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_security_notice_source();
