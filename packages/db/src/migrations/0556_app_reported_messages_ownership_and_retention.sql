-- app_reported_messages already holds production rows. Each locking statement
-- runs in its own transaction with a short lock_timeout and a bounded retry,
-- and the two new indexes build concurrently, so a retry after a partial failure
-- never leaves a lock held for a long wait or a half-built index in place.
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.app_reported_messages')
      AND attname = 'kilo_user_id' AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id" text;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Add the foreign key as NOT VALID first: that takes only metadata work. The
-- separate VALIDATE below scans under SHARE UPDATE EXCLUSIVE, which does not
-- block normal reads and writes, instead of scanning under ACCESS EXCLUSIVE.
BEGIN;
--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.app_reported_messages')
      AND contype = 'f'
      AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'::name
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages"
        ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk"
        FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id")
        ON DELETE set null ON UPDATE cascade NOT VALID;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Backfill in its own transaction. The UPDATE is idempotent, so a retry after a
-- partial commit only touches rows still missing an owner. It scans the whole
-- table, so it disables statement_timeout for the duration of the transaction.
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..10 LOOP
    BEGIN
      UPDATE "app_reported_messages" AS arm
      SET "kilo_user_id" = cs."kilo_user_id"
      FROM "cli_sessions" AS cs
      WHERE arm."cli_session_id" = cs."session_id"
        AND arm."kilo_user_id" IS NULL
        AND cs."kilo_user_id" IS NOT NULL;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.app_reported_messages')
      AND contype = 'f'
      AND conname = 'app_reported_messages_kilo_user_id_kilocode_users_id_fk'::name
      AND NOT convalidated
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "app_reported_messages"
        VALIDATE CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_kilo_user_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_created_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
