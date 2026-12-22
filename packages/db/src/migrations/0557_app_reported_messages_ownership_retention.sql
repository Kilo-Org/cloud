-- Ownership is added additively. The column and its foreign key each take a short lock on
-- the busy "app_reported_messages" table, so each runs in its own transaction with a
-- bounded lock wait and retry. A failed lock attempt releases its request instead of
-- holding a lock on one table while queuing for the other. The foreign key is added NOT
-- VALID and validated in a later transaction, so adding it never scans the table while
-- holding a write-blocking lock. Legacy rows cannot be attributed from the client-supplied
-- cli_session_id, so none are backfilled here; the retention cleanup removes unowned rows
-- in bounded batches, and account erasure deletes the rows owned by the erased user.
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_attribute
		WHERE attrelid = to_regclass('public.app_reported_messages')
			AND attname = 'kilo_user_id'
			AND NOT attisdropped
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;
			RETURN;
		EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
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
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.app_reported_messages')
			AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'
			AND contype = 'f'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE cascade NOT VALID;
			RETURN;
		EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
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
-- The validating scan may outlast the server default statement_timeout, so lift it here.
-- Waiting for SHARE UPDATE EXCLUSIVE does not queue reads or writes behind this transaction,
-- so the lock wait can be longer than for the write-blocking ADD CONSTRAINT step.
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.app_reported_messages')
			AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'
			AND contype = 'f'
			AND NOT convalidated
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "app_reported_messages" VALIDATE CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk";
			RETURN;
		EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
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
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
