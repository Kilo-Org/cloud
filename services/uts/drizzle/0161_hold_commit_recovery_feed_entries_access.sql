SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
ALTER TABLE uts.authority_holds
  VALIDATE CONSTRAINT authority_holds_recovery_feed_entries_check;
