-- ADD COLUMN takes an ACCESS EXCLUSIVE lock on the busy organizations table. Give it its own
-- transaction, take the lock with a short wait, and retry inside the block: a failed attempt
-- releases the request, so traffic is never blocked for longer than the timeout. The column is
-- nullable without a default, so adding it is metadata-only and does not rewrite the table.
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
			AND attname = 'directory_adopted_at'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "organizations" ADD COLUMN "directory_adopted_at" timestamp with time zone;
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
