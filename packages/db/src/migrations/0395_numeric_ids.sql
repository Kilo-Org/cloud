-- The first transaction is atomic, so the user sequence marks whether all of it already applied.
-- A failed concurrent index build commits these parts without recording the migration, so every
-- statement here must survive a retry.
DO $$
BEGIN
	IF to_regclass('public.kilocode_users_user_numeric_id_seq') IS NULL THEN
		CREATE SEQUENCE "public"."kilocode_users_user_numeric_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1;
		CREATE SEQUENCE "public"."organizations_organization_numeric_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1;
	END IF;
END $$;--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Each ADD COLUMN takes an ACCESS EXCLUSIVE lock on a busy table. Give each column its own
-- transaction, take the lock with a short wait, and retry inside the block: a failed attempt
-- releases the request, so traffic is never blocked for longer than the timeout. The columns are
-- nullable without a default, so adding them is metadata-only and does not rewrite the table.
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
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "kilocode_users" ADD COLUMN "user_numeric_id" integer;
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
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "organizations" ADD COLUMN "organization_numeric_id" integer;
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
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under its name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "UQ_kilocode_users_user_numeric_id";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_kilocode_users_user_numeric_id" ON "kilocode_users" USING btree ("user_numeric_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_organizations_organization_numeric_id";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_organizations_organization_numeric_id" ON "organizations" USING btree ("organization_numeric_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
