SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (purpose, email_hash, hour_started_at, day_started_at),
  UPDATE (hour_started_at, sent_in_hour, links_in_hour) ON uts.email_code_limits TO uts_app;
--> statement-breakpoint
GRANT INSERT (purpose, email_hash, email, link_hash, code_hash, binder_hash, return_to, expires_at),
  UPDATE (consumed_at) ON uts.email_codes TO uts_app;
--> statement-breakpoint
GRANT INSERT (id, primary_email) ON uts.accounts TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, provider, provider_subject, verified_email, sso_connection_id, gate_pass_id, last_used_at),
  UPDATE (last_used_at) ON uts.sign_in_methods TO uts_app;
--> statement-breakpoint
GRANT SELECT (subject, primary_email) ON uts.pending_mailbox_moves TO uts_app;
--> statement-breakpoint
GRANT SELECT (subject, target_ref, effective_ref) ON uts.credential_removal_fences TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_deleted_account_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM uts.lock_subject(NEW.id);
  IF EXISTS (SELECT 1 FROM uts.subject_tombstones WHERE subject = NEW.id AND reason = 'account_deleted') THEN
    RAISE EXCEPTION 'a permanently deleted account cannot be recreated' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_deleted_account_insert() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER accounts_guard_deleted_insert BEFORE INSERT ON uts.accounts
  FOR EACH ROW EXECUTE FUNCTION uts.guard_deleted_account_insert();
