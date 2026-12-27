SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Resolved committed holds retain whether their commit quarantined the account for staff
-- credential recovery, so commit and status replays keep answering the same refusal after a lost
-- response. The flag is only meaningful on a committed hold.

-- Acquire ACCESS EXCLUSIVE on authority_holds with bounded NOWAIT retries so live hold reads and
-- writes never queue behind DDL. The check is added NOT VALID here and validated in 0174 under
-- SHARE UPDATE EXCLUSIVE.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.authority_holds IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE uts.authority_holds
  ADD COLUMN recovery_required boolean DEFAULT false NOT NULL;
--> statement-breakpoint

ALTER TABLE uts.authority_holds
  ADD CONSTRAINT authority_holds_recovery_required_check
  CHECK (NOT recovery_required OR state = 'committed') NOT VALID;
--> statement-breakpoint

GRANT SELECT (recovery_required), UPDATE (recovery_required) ON uts.authority_holds TO uts_app;
