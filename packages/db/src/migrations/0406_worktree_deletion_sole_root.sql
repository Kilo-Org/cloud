-- Drizzle runs every pending migration inside one transaction. Close it before
-- this migration's own transaction and reopen it at the end so the following
-- migrations still run in the migrator's transaction.
--
-- Each ADD COLUMN takes an ACCESS EXCLUSIVE lock on a busy table, so give it its
-- own transaction, take the lock with a short wait, and retry inside the block:
-- a failed attempt releases the request, so traffic is never blocked for longer
-- than the timeout.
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
		WHERE attrelid = to_regclass('public.cloud_agent_worktrees')
			AND attname = 'deletion_sole_root_session_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "cloud_agent_worktrees" ADD COLUMN "deletion_sole_root_session_id" text;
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
