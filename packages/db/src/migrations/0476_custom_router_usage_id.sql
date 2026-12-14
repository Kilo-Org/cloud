-- The statement in the block is the generated DDL. ADD COLUMN takes an ACCESS EXCLUSIVE lock on the
-- busy "microdollar_usage_metadata" table, which would queue every usage write behind a long-running
-- reader. As in 0442 and 0455, the DDL gets its own short transaction, the lock is taken with a
-- short wait and retried inside the block (a failed attempt rolls back its subtransaction and
-- releases its lock request), and the block is skipped once the column exists, so a retried deploy
-- does not take the lock again. The column is nullable without a default, so adding it is
-- metadata-only and does not rewrite the table.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.microdollar_usage_metadata')
			AND attname = 'custom_router_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "custom_router_id" uuid;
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
