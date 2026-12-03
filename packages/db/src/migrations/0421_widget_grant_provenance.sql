-- Nullable ADD COLUMN statements on a busy table take an ACCESS EXCLUSIVE lock. Give them
-- one transaction with a short lock wait and retry inside the block, so a failed attempt
-- releases the request and traffic is never blocked for longer than the timeout. Each
-- pg_attribute guard makes a retry after a partial commit skip its statement.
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
	LOOP
		BEGIN
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('public.user_activity_tokens')
					AND attname = 'grant_id'
					AND NOT attisdropped
			) THEN
				ALTER TABLE "user_activity_tokens" ADD COLUMN "grant_id" text;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('public.user_activity_tokens')
					AND attname = 'grant_revision'
					AND NOT attisdropped
			) THEN
				ALTER TABLE "user_activity_tokens" ADD COLUMN "grant_revision" bigint;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('public.user_activity_tokens')
					AND attname = 'grant_expires_at'
					AND NOT attisdropped
			) THEN
				ALTER TABLE "user_activity_tokens" ADD COLUMN "grant_expires_at" timestamp with time zone;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('public.user_activity_tokens')
					AND attname = 'retired_at'
					AND NOT attisdropped
			) THEN
				ALTER TABLE "user_activity_tokens" ADD COLUMN "retired_at" timestamp with time zone;
			END IF;
			IF NOT EXISTS (
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('public.user_activity_tokens')
					AND attname = 'operation_sequence'
					AND NOT attisdropped
			) THEN
				ALTER TABLE "user_activity_tokens" ADD COLUMN "operation_sequence" bigint DEFAULT 0 NOT NULL;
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
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;