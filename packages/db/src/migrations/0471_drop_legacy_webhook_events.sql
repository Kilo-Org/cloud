-- Drops the legacy, unpartitioned webhook_events table. The app stopped reading and writing it
-- before this migration, and writes moved to webhook_events_v2 on 2026-11-20.
-- Nothing else depends on the table: no view, trigger, publication, policy or other foreign key.
-- Its indexes, constraints and defaults go with it. Plain DROP TABLE (no CASCADE) fails instead of
-- silently dropping an unexpected dependent object.
-- Each foreign key is dropped in its own transaction, because it locks both webhook_events and the
-- busy table it references, and each statement is guarded so a partial run can be retried.
-- lock_timeout makes a transaction give up instead of queueing live writes behind it. Each attempt
-- runs in a subtransaction, so a timed-out attempt releases its lock request before the retry.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      ALTER TABLE IF EXISTS "webhook_events" DROP CONSTRAINT IF EXISTS "webhook_events_owned_by_organization_id_organizations_id_fk";
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 5 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      ALTER TABLE IF EXISTS "webhook_events" DROP CONSTRAINT IF EXISTS "webhook_events_owned_by_user_id_kilocode_users_id_fk";
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 5 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TABLE IF EXISTS "webhook_events";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
