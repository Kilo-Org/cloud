CREATE TABLE "github_signing_key_cleanups" (
	"kms_key_arn" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" DROP CONSTRAINT "user_github_app_tokens_signing_key_check";--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_key_kms_key_arn" text;--> statement-breakpoint
CREATE INDEX "IDX_github_signing_key_cleanups_next_attempt_at" ON "github_signing_key_cleanups" USING btree ("next_attempt_at");--> statement-breakpoint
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
          AND "user_github_app_tokens"."signing_key_kms_key_arn" IS NOT NULL))));