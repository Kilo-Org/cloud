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
		WHERE attrelid = to_regclass('public.platform_bot_grants')
			AND attname = 'authorizer_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_bot_grants" ADD COLUMN "authorizer_id" text;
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
		WHERE attrelid = to_regclass('public.platform_bot_grants')
			AND attname = 'revoke_due_at'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "platform_bot_grants" ADD COLUMN "revoke_due_at" timestamp with time zone DEFAULT now() NOT NULL;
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
DROP INDEX CONCURRENTLY IF EXISTS "platform_bot_grants_pending_revoke_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "platform_bot_grants_pending_revoke_idx" ON "platform_bot_grants" USING btree ("environment","revoke_due_at","grant_id") WHERE "platform_bot_grants"."revoked_at" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
