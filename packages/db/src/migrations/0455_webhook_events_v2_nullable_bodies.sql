-- The two statements in the block are the generated DDL. On the partitioned "webhook_events_v2"
-- each takes an ACCESS EXCLUSIVE lock on the parent and every partition, which would queue every
-- webhook insert behind a long-running reader. As in 0426, the DDL gets its own short transaction,
-- the lock is taken with a short wait and retried inside the block (a failed attempt rolls back its
-- subtransaction and releases its locks), and the block is skipped once both columns are nullable,
-- so a retried deploy does not take the lock again.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.webhook_events_v2')
			AND attname IN ('payload', 'headers')
			AND attnotnull
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "webhook_events_v2" ALTER COLUMN "payload" DROP NOT NULL;
			ALTER TABLE "webhook_events_v2" ALTER COLUMN "headers" DROP NOT NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
