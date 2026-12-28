-- Hand-written from the generated DDL. As generated, the ALTER would take an ACCESS EXCLUSIVE lock on
-- the busy "microdollar_usage_metadata" with no lock timeout, so a long-running reader would queue
-- every usage insert behind the migration.
--
-- The lock is taken with a short wait and retried inside the block: a failed attempt rolls back its
-- subtransaction and releases its lock request, so traffic never waits behind the migration for
-- longer than the timeout. The block is skipped once the column is nullable, checked in the catalog
-- without taking a lock, so a retried deploy does not take the lock again.
--
-- DROP NOT NULL is catalog-only: it does not rewrite or scan the table. It is not blocked by the
-- usage view that selects the column (PostgreSQL only rejects changes to the column's type or a drop
-- of the column), so the view needs no recreation and keeps exposing "message_id".
--
-- Drizzle runs all pending migrations in one transaction, so the DDL gets its own short transaction,
-- as in 0426 and 0464: otherwise the lock would last until later migrations finish, and locks taken
-- by earlier migrations would be held while this one waits.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = 'public.microdollar_usage_metadata'::regclass AND attname = 'message_id' AND attnotnull AND NOT attisdropped
	) THEN
		FOR attempt IN 1..10 LOOP
			BEGIN
				ALTER TABLE "microdollar_usage_metadata" ALTER COLUMN "message_id" DROP NOT NULL;
				EXIT;
			EXCEPTION WHEN lock_not_available THEN
				IF attempt = 10 THEN RAISE; END IF;
				PERFORM pg_sleep(0.2);
			END;
		END LOOP;
	END IF;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
