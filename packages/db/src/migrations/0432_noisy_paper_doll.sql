-- The ADD COLUMN takes an ACCESS EXCLUSIVE lock on a table that live dispatch and
-- callback traffic writes. Give it its own transaction, take the lock with a short
-- wait, and retry inside the block: a failed attempt releases the request, so traffic
-- waits at most one lock_timeout per attempt. The column guard makes a retry after a
-- partially applied migration a no-op.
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
