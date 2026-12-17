-- Each committed phase can be retried before Drizzle records the migration.
DO $$
BEGIN
    IF to_regclass('public.github_signing_key_cleanups') IS NULL THEN
        CREATE TABLE "github_signing_key_cleanups" (
            "kms_key_arn" text PRIMARY KEY NOT NULL,
            "reason" text NOT NULL,
            "attempts" integer DEFAULT 0 NOT NULL,
            "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
            "created_at" timestamp with time zone DEFAULT now() NOT NULL
        );
        CREATE INDEX "IDX_github_signing_key_cleanups_next_attempt_at" ON "github_signing_key_cleanups" USING btree ("next_attempt_at");
    END IF;
END $$;
--> statement-breakpoint
COMMIT;
--> statement-breakpoint
-- Replace the check atomically with the new column. Defer the existing-row scan
-- so the brief ACCESS EXCLUSIVE lock covers only the schema changes.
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
        WHERE attrelid = 'public.user_github_app_tokens'::regclass
            AND attname = 'signing_key_kms_key_arn'
            AND NOT attisdropped
    ) THEN
        RETURN;
    END IF;
    LOOP
        BEGIN
            ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_key_kms_key_arn" text;
            ALTER TABLE "user_github_app_tokens" DROP CONSTRAINT "user_github_app_tokens_signing_key_check";
            ALTER TABLE "user_github_app_tokens" ADD CONSTRAINT "user_github_app_tokens_signing_key_check" CHECK (("user_github_app_tokens"."signing_key_encrypted" IS NULL
                AND "user_github_app_tokens"."signing_key_kms_key_arn" IS NULL
                AND "user_github_app_tokens"."signing_public_key" IS NULL
                AND "user_github_app_tokens"."signing_key_updated_at" IS NULL)
                OR ("user_github_app_tokens"."github_app_type" = 'standard'
                AND "user_github_app_tokens"."signing_public_key" IS NOT NULL
                AND "user_github_app_tokens"."signing_key_updated_at" IS NOT NULL
                AND "user_github_app_tokens"."signing_key_version" > 0
                AND (("user_github_app_tokens"."signing_key_encrypted" IS NOT NULL
                  AND "user_github_app_tokens"."signing_key_kms_key_arn" IS NULL)
                  OR ("user_github_app_tokens"."signing_key_encrypted" IS NULL
                  AND "user_github_app_tokens"."signing_key_kms_key_arn" IS NOT NULL)))) NOT VALID;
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
-- Validate under SHARE UPDATE EXCLUSIVE, which permits normal reads and writes.
BEGIN;
--> statement-breakpoint
SET LOCAL statement_timeout = 0;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" VALIDATE CONSTRAINT "user_github_app_tokens_signing_key_check";
