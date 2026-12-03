-- A failed concurrent index build commits the columns without recording the migration, so every
-- statement here must survive a retry. Each ADD COLUMN takes an ACCESS EXCLUSIVE lock on a busy
-- table: give each its own transaction, take the lock with a short wait, and retry inside the
-- block, so traffic is never blocked for longer than the timeout.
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
		WHERE attrelid = to_regclass('public.user_activity_tokens')
			AND attname = 'uts_sid'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "user_activity_tokens" ADD COLUMN "uts_sid" text;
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
		WHERE attrelid = to_regclass('public.user_push_tokens')
			AND attname = 'uts_sid'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "user_push_tokens" ADD COLUMN "uts_sid" text;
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
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_activity_tokens_uts_sid";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_activity_tokens_uts_sid" ON "user_activity_tokens" USING btree ("uts_sid") WHERE "user_activity_tokens"."uts_sid" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_push_tokens_uts_sid";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_push_tokens_uts_sid" ON "user_push_tokens" USING btree ("uts_sid") WHERE "user_push_tokens"."uts_sid" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
