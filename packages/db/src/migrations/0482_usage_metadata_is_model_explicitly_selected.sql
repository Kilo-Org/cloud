-- Hand-written in the shape of 0426, 0464 and 0469. The DDL below is the generated DDL. As
-- generated, it would take an ACCESS EXCLUSIVE lock on the busy "microdollar_usage_metadata" with
-- no lock timeout, so a long-running reader would queue every usage insert behind the migration.
-- A nullable column with no default is a catalog-only change, so the lock is held only briefly.
--
-- The lock is taken with a short wait and retried inside the block: a failed attempt rolls back its
-- subtransaction and releases its locks, so traffic never waits behind the migration for longer than
-- the timeout. The block is skipped once the column exists, checked in the catalog without taking a
-- lock, so a retried deploy does not take the lock again.
--
-- Drizzle runs all pending migrations in one transaction, so the DDL gets its own short transaction:
-- otherwise the lock would last until later migrations finish, and locks taken by earlier migrations
-- would be held while this one waits.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = 'public.microdollar_usage_metadata'::regclass AND attname = 'is_model_explicitly_selected' AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "is_model_explicitly_selected" boolean;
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
