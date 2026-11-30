-- Only deploy after the numeric id backfill has filled every existing row. A NULL left in
-- kilocode_users fails VALIDATE CONSTRAINT below; a NULL left in organizations fails its SET NOT
-- NULL. Either failure leaves the migration unrecorded and safe to rerun once the data is fixed.
--
-- A plain SET NOT NULL scans the whole table to prove it has no NULLs while it holds an ACCESS
-- EXCLUSIVE lock, which blocks every read and write for the length of the scan. kilocode_users is
-- large and busy, so it is made NOT NULL in steps instead:
--   a. ADD a NOT VALID CHECK (user_numeric_id IS NOT NULL). It takes ACCESS EXCLUSIVE only to
--      update the catalog; it does not scan, and it already rejects new NULLs.
--   b. VALIDATE the check. It scans the table under SHARE UPDATE EXCLUSIVE, which does not block
--      reads or writes.
--   c. SET NOT NULL. PostgreSQL 12+ proves the column has no NULLs from the validated check and
--      skips the scan, so the ACCESS EXCLUSIVE lock is brief.
--   d. DROP the now-redundant check.
-- Each step runs in its own transaction and is guarded on catalog state, so a failed or cancelled
-- run resumes where it stopped. Steps that take ACCESS EXCLUSIVE wait at most lock_timeout and
-- retry inside their block, so they never stall traffic for longer than the timeout per attempt.
-- organizations is small enough for a plain SET NOT NULL with the same guard and retry.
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
