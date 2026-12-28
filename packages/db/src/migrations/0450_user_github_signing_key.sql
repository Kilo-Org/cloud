ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_key_encrypted" text;--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_public_key" text;--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_key_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD COLUMN "signing_key_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "user_github_app_tokens" ADD CONSTRAINT "user_github_app_tokens_signing_key_check" CHECK (("user_github_app_tokens"."signing_key_encrypted" IS NULL
        AND "user_github_app_tokens"."signing_public_key" IS NULL
        AND "user_github_app_tokens"."signing_key_updated_at" IS NULL)
        OR ("user_github_app_tokens"."github_app_type" = 'standard'
        AND "user_github_app_tokens"."signing_key_encrypted" IS NOT NULL
        AND "user_github_app_tokens"."signing_public_key" IS NOT NULL
        AND "user_github_app_tokens"."signing_key_updated_at" IS NOT NULL
        AND "user_github_app_tokens"."signing_key_version" > 0));