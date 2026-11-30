-- The defaults are set in a separate migration from 0395's ADD COLUMN: adding a column with a
-- volatile nextval() default rewrites every existing row under an ACCESS EXCLUSIVE lock, while
-- SET DEFAULT on an existing column only changes the catalog. Existing rows are filled by the
-- scheduled backfill instead.
--
-- Each SET DEFAULT still takes a brief ACCESS EXCLUSIVE lock on a busy table. One transaction that
-- holds the lock on kilocode_users while it waits for organizations deadlocks with live traffic
-- that locks the two tables in the opposite order, so give each table its own transaction, take
-- the lock with a short wait, and retry inside the block.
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
		SELECT 1 FROM pg_attrdef d
		JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
		WHERE d.adrelid = to_regclass('public.kilocode_users')
			AND a.attname = 'user_numeric_id'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" ALTER COLUMN "user_numeric_id" SET DEFAULT nextval('kilocode_users_user_numeric_id_seq');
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
		SELECT 1 FROM pg_attrdef d
		JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
		WHERE d.adrelid = to_regclass('public.organizations')
			AND a.attname = 'organization_numeric_id'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "organizations" ALTER COLUMN "organization_numeric_id" SET DEFAULT nextval('organizations_organization_numeric_id_seq');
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
