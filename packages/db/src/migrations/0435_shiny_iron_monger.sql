-- Nullable ADD COLUMN on a busy table takes an ACCESS EXCLUSIVE lock. Give it one
-- transaction with a short lock wait and retry inside the block, so a failed attempt
-- releases the request and traffic is never blocked for longer than the timeout. The
-- pg_attribute guard makes a retry after a partial apply skip the statement.
-- This follows 0422_widget_grant_provenance.sql: the leading COMMIT closes Drizzle's
-- outer transaction and the final BEGIN restores it for the migrator's bookkeeping.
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
		WHERE attrelid = to_regclass('public.cloud_agent_code_review_attempts')
			AND attname = 'thread_resolution'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "cloud_agent_code_review_attempts" ADD COLUMN "thread_resolution" jsonb;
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
