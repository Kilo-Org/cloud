-- A nullable ADD COLUMN on a busy table takes an ACCESS EXCLUSIVE lock. Give it its own
-- transaction with a short lock wait and retry inside the block, so a failed attempt releases
-- the request and traffic is never blocked for longer than the timeout. The pg_attribute guard
-- makes a retry after a partial commit skip the statement.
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
			AND attname = 'grant_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "user_activity_tokens" ADD COLUMN "grant_id" text;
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