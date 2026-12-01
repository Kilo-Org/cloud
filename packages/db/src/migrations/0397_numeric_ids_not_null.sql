-- Rows created before 0396 set the column defaults have NULL numeric ids. The scheduled backfill
-- filled them only where its cron ran (production), so this migration fills any that remain
-- from the column default before it makes the columns NOT NULL. The fills leave updated_at alone.
--
-- A plain SET NOT NULL scans the whole table to prove it has no NULLs while it holds an ACCESS
-- EXCLUSIVE lock, which blocks every read and write for the length of the scan. kilocode_users is
-- large and busy, so it is made NOT NULL in steps instead:
--   0. Fill NULL ids. This only locks the rows it updates, so it does not block other traffic.
--   a. ADD a NOT VALID CHECK (user_numeric_id IS NOT NULL), and in the same transaction fill any
--      NULL id written since step 0. The ADD takes ACCESS EXCLUSIVE but does not scan; the fill
--      finds the few remaining rows through the column's unique index. From here on the check
--      rejects new NULLs, and no existing row is NULL, so the check never blocks an update to an
--      existing row, even if a later step fails and leaves it in place.
--   b. VALIDATE the check. It scans the table under SHARE UPDATE EXCLUSIVE, which does not block
--      reads or writes.
--   c. SET NOT NULL. PostgreSQL 12+ proves the column has no NULLs from the validated check and
--      skips the scan, so the ACCESS EXCLUSIVE lock is brief.
--   d. DROP the now-redundant check.
-- Each step runs in its own transaction and is guarded on catalog state, so a failed or cancelled
-- run resumes where it stopped. Steps that take a lock wait at most lock_timeout and retry inside
-- their block, so they never stall traffic for longer than the timeout per attempt.
-- organizations is small enough to fill and SET NOT NULL in one transaction under its lock.
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.kilocode_users')
			AND attname = 'user_numeric_id'
			AND attnotnull
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			UPDATE "kilocode_users" SET "user_numeric_id" = DEFAULT WHERE "user_numeric_id" IS NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.kilocode_users')
			AND conname = 'kilocode_users_user_numeric_id_not_null'
			AND contype = 'c'
	) OR EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.kilocode_users')
			AND attname = 'user_numeric_id'
			AND attnotnull
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" ADD CONSTRAINT "kilocode_users_user_numeric_id_not_null" CHECK ("user_numeric_id" IS NOT NULL) NOT VALID;
			-- ACCESS EXCLUSIVE is held now, so no other transaction holds a row lock to wait on.
			UPDATE "kilocode_users" SET "user_numeric_id" = DEFAULT WHERE "user_numeric_id" IS NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- The validating scan may outlast the server default statement_timeout, so lift it here. Waiting
-- for SHARE UPDATE EXCLUSIVE does not queue reads or writes behind this transaction, so the lock
-- wait can be longer than for the ACCESS EXCLUSIVE steps. The longer wait lets PostgreSQL cancel
-- an autovacuum that holds the lock (after deadlock_timeout) before this attempt gives up.
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.kilocode_users')
			AND conname = 'kilocode_users_user_numeric_id_not_null'
			AND contype = 'c'
			AND convalidated
	) OR EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.kilocode_users')
			AND attname = 'user_numeric_id'
			AND attnotnull
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" VALIDATE CONSTRAINT "kilocode_users_user_numeric_id_not_null";
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.kilocode_users')
			AND attname = 'user_numeric_id'
			AND attnotnull
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" ALTER COLUMN "user_numeric_id" SET NOT NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.kilocode_users')
			AND conname = 'kilocode_users_user_numeric_id_not_null'
			AND contype = 'c'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" DROP CONSTRAINT IF EXISTS "kilocode_users_user_numeric_id_not_null";
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.organizations')
			AND attname = 'organization_numeric_id'
			AND attnotnull
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			-- Take the lock first, so no NULL can be written between the fill and SET NOT NULL and
			-- the fill never waits on a row lock.
			LOCK TABLE "organizations" IN ACCESS EXCLUSIVE MODE;
			UPDATE "organizations" SET "organization_numeric_id" = DEFAULT WHERE "organization_numeric_id" IS NULL;
			ALTER TABLE "organizations" ALTER COLUMN "organization_numeric_id" SET NOT NULL;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
