SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Validate the NOT VALID check added by 0173 under SHARE UPDATE EXCLUSIVE so live authority-hold
-- reads and writes keep running during the scan. No stronger lock is acquired in this migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE uts.authority_holds
  VALIDATE CONSTRAINT authority_holds_recovery_required_check;
