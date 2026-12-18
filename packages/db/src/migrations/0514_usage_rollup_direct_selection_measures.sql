-- Hand-written. The ALTER statements below are the generated DDL. As generated, they would take
-- ACCESS EXCLUSIVE locks on the partitioned "usage_daily" and "usage_hourly", and on every
-- partition, with no lock timeout, so a long-running usage report would queue every other read of
-- the table behind the migration. A column with a constant default is a catalog-only change, so
-- each lock is held only briefly.
--
-- Each table is altered in its own short transaction, so a wait on one table never holds the lock
-- on the other. The lock is taken with a short wait and retried inside the block: a failed attempt
-- rolls back its subtransaction and releases its locks, so traffic never waits behind the migration
-- for longer than the timeout. Each column is checked in the catalog without taking a lock, so a
-- retried deploy skips the columns that exist.
--
-- Drizzle runs all pending migrations in one transaction, so the DDL gets its own transactions:
-- otherwise the locks would last until later migrations finish, and locks taken by earlier
-- migrations would be held while these wait.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	LOOP
		BEGIN
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_daily'::regclass AND attname = 'direct_selection_request_count' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_daily" ADD COLUMN "direct_selection_request_count" integer DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_daily'::regclass AND attname = 'direct_selection_error_count' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_daily" ADD COLUMN "direct_selection_error_count" integer DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_daily'::regclass AND attname = 'direct_selection_cost_microdollars' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_daily" ADD COLUMN "direct_selection_cost_microdollars" bigint DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_daily'::regclass AND attname = 'direct_selection_market_cost_microdollars' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_daily" ADD COLUMN "direct_selection_market_cost_microdollars" bigint DEFAULT 0 NOT NULL;
			END IF;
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
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	LOOP
		BEGIN
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_hourly'::regclass AND attname = 'direct_selection_request_count' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_hourly" ADD COLUMN "direct_selection_request_count" integer DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_hourly'::regclass AND attname = 'direct_selection_error_count' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_hourly" ADD COLUMN "direct_selection_error_count" integer DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_hourly'::regclass AND attname = 'direct_selection_cost_microdollars' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_hourly" ADD COLUMN "direct_selection_cost_microdollars" bigint DEFAULT 0 NOT NULL;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = 'public.usage_hourly'::regclass AND attname = 'direct_selection_market_cost_microdollars' AND NOT attisdropped
			) THEN
				ALTER TABLE "usage_hourly" ADD COLUMN "direct_selection_market_cost_microdollars" bigint DEFAULT 0 NOT NULL;
			END IF;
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
