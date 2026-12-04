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
