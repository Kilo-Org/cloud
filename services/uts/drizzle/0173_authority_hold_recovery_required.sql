SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Resolved committed holds retain whether their commit quarantined the account for staff
-- credential recovery, so commit and status replays keep answering the same refusal after a lost
-- response. The flag is only meaningful on a committed hold.
ALTER TABLE uts.authority_holds
  ADD COLUMN recovery_required boolean DEFAULT false NOT NULL;
--> statement-breakpoint

ALTER TABLE uts.authority_holds
  ADD CONSTRAINT authority_holds_recovery_required_check
  CHECK (NOT recovery_required OR state = 'committed');
--> statement-breakpoint

GRANT SELECT (recovery_required), UPDATE (recovery_required) ON uts.authority_holds TO uts_app;
