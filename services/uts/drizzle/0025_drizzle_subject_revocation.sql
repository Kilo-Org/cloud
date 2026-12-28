SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT UPDATE (status_version, updated_at, revoked_before) ON uts.accounts TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.accounts, uts.credential_removal_fences TO uts_app;
--> statement-breakpoint
GRANT INSERT (reason) ON uts.subject_tombstones TO uts_app;
--> statement-breakpoint

ALTER FUNCTION uts.end_subject_workflow_grants() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION uts.end_removed_member_workflow_grants() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION uts.clear_deleted_pending_mailbox_move() SECURITY DEFINER;
--> statement-breakpoint
ALTER FUNCTION uts.clear_deleted_absent_membership_receipts() SECURITY DEFINER;
--> statement-breakpoint

CREATE FUNCTION uts.guard_account_revocation_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status_version < OLD.status_version OR
    (OLD.revoked_before IS NOT NULL AND (NEW.revoked_before IS NULL OR NEW.revoked_before < OLD.revoked_before))
  THEN
    RAISE EXCEPTION 'subject revocation cannot regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_revocation_progress
BEFORE UPDATE OF status_version, revoked_before ON uts.accounts
FOR EACH ROW EXECUTE FUNCTION uts.guard_account_revocation_progress();
--> statement-breakpoint

CREATE FUNCTION uts.guard_account_erasure() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.subject_tombstones
    WHERE subject = OLD.id AND reason = 'account_deleted') OR NOT EXISTS (
      SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = OLD.id
        AND revoked_at = now() AND revoked_before >= OLD.revoked_before
    ) THEN
    RAISE EXCEPTION 'account erasure requires a deletion tombstone and current cutoff' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_erasure BEFORE DELETE ON uts.accounts
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_account_erasure();
--> statement-breakpoint
CREATE POLICY accounts_app_erase ON uts.accounts FOR DELETE TO uts_app USING (true);
--> statement-breakpoint
GRANT INSERT (status, blocked_at, status_version, email_version, imported_at, revoked_before, credential_import_version),
  UPDATE (primary_email, email_version, credential_recovery_required),
  SELECT (credential_import_version, credential_recovery_required) ON uts.accounts TO uts_app;
--> statement-breakpoint
CREATE POLICY accounts_import_shape ON uts.accounts AS RESTRICTIVE FOR INSERT TO uts_app WITH CHECK (
  (imported_at IS NULL AND credential_import_version IS NULL AND status = 'active'
    AND status_version = 0 AND email_version = 0 AND revoked_before IS NULL)
  OR (imported_at = now() AND credential_import_version IS NOT NULL
    AND credential_import_version = status_version AND credential_import_version = email_version
    AND id !~ '^(uts_|bot-(ci|internal)-)')
);
--> statement-breakpoint
CREATE FUNCTION uts.guard_account_recovery_stop() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'credential recovery stop cannot be cleared by an authority sync' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_recovery_stop BEFORE UPDATE OF credential_recovery_required ON uts.accounts
FOR EACH ROW WHEN (OLD.credential_recovery_required AND NOT NEW.credential_recovery_required)
EXECUTE FUNCTION uts.guard_account_recovery_stop();
--> statement-breakpoint
CREATE FUNCTION uts.guard_account_mailbox_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.email_version < OLD.email_version OR NOT EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    WHERE receipt.target = NEW.id AND receipt.operation = 'email_sync'
      AND receipt.source_version = NEW.email_version AND receipt.created_at = now()
      AND (NEW.primary_email = OLD.primary_email OR EXISTS (
        SELECT 1 FROM uts.audit_events AS event
        WHERE event.account_id = NEW.id AND event.created_at = now() AND event.txid = pg_current_xact_id()
          AND event.event_type = 'ai.kilo.uts.primary_email.synced'
          AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      ))
  ) THEN
    RAISE EXCEPTION 'account mailbox change requires the matching authority operation' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER accounts_guard_mailbox_update AFTER UPDATE ON uts.accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND
  (OLD.email_version <> NEW.email_version OR OLD.primary_email <> NEW.primary_email))
EXECUTE FUNCTION uts.guard_account_mailbox_update();
--> statement-breakpoint
GRANT SELECT (id, operation, source_version, created_at), DELETE ON uts.subject_tombstones TO uts_app;
--> statement-breakpoint
ALTER TABLE uts.subject_tombstones ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY subject_tombstones_read ON uts.subject_tombstones FOR SELECT TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY subject_tombstones_insert ON uts.subject_tombstones FOR INSERT TO uts_app WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY subject_tombstones_import_cleanup ON uts.subject_tombstones FOR DELETE TO uts_app USING (
  reason IS DISTINCT FROM 'account_deleted'
  AND EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = subject AND account.imported_at = now())
);
--> statement-breakpoint
GRANT SELECT (source_version, legacy_class), INSERT (subject, target_ref, effective_ref, source_version, legacy_class),
  UPDATE (effective_ref, source_version, legacy_class) ON uts.credential_removal_fences TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_credential_removal_fence_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.source_version < OLD.source_version
    OR (OLD.effective_ref IS NOT NULL AND NEW.effective_ref IS DISTINCT FROM OLD.effective_ref)
    OR (OLD.legacy_class IS NOT NULL AND NEW.legacy_class IS DISTINCT FROM OLD.legacy_class)
  THEN
    RAISE EXCEPTION 'credential removal fence cannot regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER credential_removal_fences_guard_progress BEFORE UPDATE ON uts.credential_removal_fences
FOR EACH ROW EXECUTE FUNCTION uts.guard_credential_removal_fence_progress();
--> statement-breakpoint
GRANT SELECT (source_version, credential_target_ref, credential_recovery_required),
  INSERT (credential_target_ref, credential_recovery_required) ON uts.subject_operations TO uts_app;
--> statement-breakpoint
GRANT SELECT (subject, primary_email, source_version), INSERT (subject, primary_email, source_version),
  UPDATE (primary_email, source_version), DELETE ON uts.pending_mailbox_moves TO uts_app;
--> statement-breakpoint
ALTER TABLE uts.pending_mailbox_moves ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY pending_mailbox_read ON uts.pending_mailbox_moves FOR SELECT TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY pending_mailbox_insert ON uts.pending_mailbox_moves FOR INSERT TO uts_app WITH CHECK (true);
--> statement-breakpoint
CREATE POLICY pending_mailbox_update ON uts.pending_mailbox_moves FOR UPDATE TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY pending_mailbox_clear ON uts.pending_mailbox_moves FOR DELETE TO uts_app USING (
  EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = subject
    AND account.email_version > pending_mailbox_moves.source_version
    AND account.primary_email <> pending_mailbox_moves.primary_email AND account.updated_at = now())
  OR (NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = subject) AND EXISTS (
    SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = pending_mailbox_moves.subject
      AND tombstone.operation = 'email_sync' AND tombstone.source_version > pending_mailbox_moves.source_version
      AND tombstone.created_at = now()
  ))
);
--> statement-breakpoint
GRANT SELECT (subject, effect_digest, outcome, mailbox_action),
  INSERT (operation_id, subject, effect_digest, outcome, mailbox_action, expires_at)
  ON uts.unconfirmed_mailbox_receipts TO uts_app;
--> statement-breakpoint
CREATE POLICY receipt_insert ON uts.unconfirmed_mailbox_receipts FOR INSERT TO uts_app WITH CHECK (true);
--> statement-breakpoint
GRANT SELECT (account_id, mailbox_fingerprint, email_version), INSERT (account_id, mailbox_fingerprint, email_version)
  ON uts.guided_mailbox_import_proofs TO uts_app;
--> statement-breakpoint
GRANT SELECT (legacy_credential_ref), INSERT (added_at, legacy_credential_ref), DELETE ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint
ALTER TABLE uts.sign_in_methods ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY sign_in_methods_read ON uts.sign_in_methods FOR SELECT TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY sign_in_methods_use ON uts.sign_in_methods FOR UPDATE TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY sign_in_methods_insert ON uts.sign_in_methods FOR INSERT TO uts_app WITH CHECK (
  (legacy_credential_ref IS NULL AND added_at = now())
  OR (legacy_credential_ref IS NOT NULL AND EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = sign_in_methods.account_id AND account.imported_at = now()
  ))
);
--> statement-breakpoint
CREATE POLICY sign_in_methods_authority_remove ON uts.sign_in_methods FOR DELETE TO uts_app
  USING (provider = 'email' OR legacy_credential_ref IS NOT NULL);
--> statement-breakpoint
GRANT SELECT (imported_at), INSERT (added_at, imported_at), DELETE ON uts.passkey_credentials TO uts_app;
--> statement-breakpoint
ALTER TABLE uts.passkey_credentials ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY passkey_credentials_read ON uts.passkey_credentials FOR SELECT TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY passkey_credentials_use ON uts.passkey_credentials FOR UPDATE TO uts_app USING (true);
--> statement-breakpoint
CREATE POLICY passkey_credentials_insert ON uts.passkey_credentials FOR INSERT TO uts_app WITH CHECK (
  (imported_at IS NULL AND added_at = now())
  OR (imported_at = now() AND EXISTS (
    SELECT 1 FROM uts.accounts AS account
    WHERE account.id = passkey_credentials.account_id AND account.imported_at = now()
  ))
);
--> statement-breakpoint
CREATE POLICY passkey_credentials_authority_remove ON uts.passkey_credentials FOR DELETE TO uts_app
  USING (imported_at IS NOT NULL);
--> statement-breakpoint
GRANT UPDATE (expires_at) ON uts.guided_signin_continuations TO uts_app;
--> statement-breakpoint
CREATE POLICY continuation_resume ON uts.guided_signin_continuations FOR UPDATE TO uts_app USING (
  expires_at > now() AND EXISTS (SELECT 1 FROM uts.guided_resume_grants AS held
    JOIN uts.accounts AS account ON account.id = held.account_id
    WHERE held.environment = guided_signin_continuations.environment
      AND held.flow_id = guided_signin_continuations.flow_id
      AND account.status = 'active' AND account.imported_at IS NOT NULL)
) WITH CHECK (expires_at = now());
--> statement-breakpoint
CREATE FUNCTION uts.guard_authority_credential_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  authority_ref bytea;
  removed_mailbox text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM uts.accounts WHERE id = OLD.account_id) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'passkey_credentials' THEN
    authority_ref := sha256('passkey:'::bytea || OLD.credential_id);
  ELSE
    authority_ref := OLD.legacy_credential_ref;
    IF OLD.provider = 'email' THEN
      removed_mailbox := OLD.provider_subject;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.credential_removal_fences AS fence ON fence.subject = receipt.target
      AND fence.target_ref = receipt.credential_target_ref AND fence.source_version >= receipt.source_version
    JOIN uts.revocations AS feed ON feed.kind = 'subject' AND feed.subject_id = receipt.target
      AND feed.revoked_at = now()
    JOIN uts.audit_events AS event ON event.account_id = receipt.target AND event.created_at = now()
      AND event.txid = pg_current_xact_id() AND event.event_type = 'ai.kilo.uts.credential_removal.synced'
      AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'credential_removal_sync'
      AND receipt.created_at = now() AND receipt.credential_target_ref = authority_ref
  ) THEN
    RETURN NULL;
  END IF;

  IF removed_mailbox IS NOT NULL AND EXISTS (
    SELECT 1 FROM uts.subject_operations AS receipt
    JOIN uts.accounts AS account ON account.id = receipt.target AND account.email_version = receipt.source_version
    WHERE receipt.target = OLD.account_id AND receipt.operation = 'email_sync' AND receipt.created_at = now()
      AND ((account.primary_email <> removed_mailbox AND EXISTS (
        SELECT 1 FROM uts.audit_events AS event
        WHERE event.account_id = account.id AND event.created_at = now() AND event.txid = pg_current_xact_id()
          AND event.event_type = 'ai.kilo.uts.primary_email.synced'
          AND event.event #>> '{data,attributes,operationId}' = receipt.operation_id::text
      )) OR (account.primary_email = removed_mailbox AND EXISTS (
        SELECT 1 FROM uts.pending_mailbox_moves AS pending
        WHERE pending.subject = account.id AND pending.primary_email = removed_mailbox
          AND pending.source_version = receipt.source_version
      ) AND (EXISTS (
        SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
        WHERE mailbox.operation_id = receipt.operation_id AND mailbox.subject = account.id
      ) OR EXISTS (
        SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
        WHERE effect.operation_id = receipt.operation_id AND effect.effect_kind = 'email'
          AND effect.settled_result IS NOT NULL AND hold.subject = account.id
      ))))
  ) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'credential deletion requires the matching authority operation' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_in_methods_authority_delete AFTER DELETE ON uts.sign_in_methods
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_authority_credential_delete();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER passkey_credentials_authority_delete AFTER DELETE ON uts.passkey_credentials
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_authority_credential_delete();
