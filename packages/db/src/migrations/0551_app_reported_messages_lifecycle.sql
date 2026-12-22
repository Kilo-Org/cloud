-- The migrator opens a transaction. Commit it so each phase owns a short
-- transaction and can be retried if a deploy stops before Drizzle records the
-- migration.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.app_reported_messages'::regclass
      AND attname = 'kilo_user_id'
      AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '500ms';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.app_reported_messages'::regclass
      AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'
      AND contype = 'f'
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE set null ON UPDATE cascade NOT VALID;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL statement_timeout = 0;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
DECLARE
  batch_size CONSTANT integer := 1000;
  updated integer;
BEGIN
  LOOP
    WITH batch AS (
      SELECT report."report_id"
      FROM "app_reported_messages" AS report
      JOIN "cli_sessions" AS session
        ON session."session_id" = report."cli_session_id"
      WHERE report."kilo_user_id" IS NULL
        AND session."kilo_user_id" IS NOT NULL
      ORDER BY report."report_id"
      LIMIT batch_size
    ),
    updated_rows AS (
      UPDATE "app_reported_messages" AS report
      SET "kilo_user_id" = session."kilo_user_id"
      FROM "cli_sessions" AS session, batch
      WHERE report."report_id" = batch."report_id"
        AND session."session_id" = report."cli_session_id"
      RETURNING report."report_id"
    )
    SELECT count(*)::int INTO updated FROM updated_rows;
    EXIT WHEN updated = 0;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL statement_timeout = 0;--> statement-breakpoint
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.app_reported_messages'::regclass
      AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'
      AND contype = 'f'
      AND convalidated
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages" VALIDATE CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.2);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_app_reported_messages_kilo_user_id_report_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_app_reported_messages_kilo_user_id_report_id" ON "app_reported_messages" USING btree ("kilo_user_id","report_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_app_reported_messages_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
