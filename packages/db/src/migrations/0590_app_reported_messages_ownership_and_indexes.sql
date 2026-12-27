-- A failed concurrent index build commits these transactions without recording the
-- migration, so every statement is guarded on its own catalog state and survives a retry.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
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
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
	attempt int := 0;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		WHERE conrelid = to_regclass('public.app_reported_messages')
			AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'
	) THEN
		RETURN;
	END IF;
	LOOP
		BEGIN
			ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE cascade;
			RETURN;
		EXCEPTION WHEN lock_not_available THEN
			attempt := attempt + 1;
			IF attempt >= 10 THEN
				RAISE;
			END IF;
			PERFORM pg_sleep(least(attempt, 5));
		END;
	END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;--> statement-breakpoint
UPDATE "app_reported_messages"
SET "kilo_user_id" = "cli_sessions"."kilo_user_id"
FROM "cli_sessions"
WHERE "app_reported_messages"."cli_session_id" = "cli_sessions"."session_id"
	AND "app_reported_messages"."cli_session_id" IS NOT NULL
	AND "app_reported_messages"."kilo_user_id" IS NULL;
