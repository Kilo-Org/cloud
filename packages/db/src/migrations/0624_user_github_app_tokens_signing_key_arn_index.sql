COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_github_app_tokens_signing_key_kms_key_arn";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_github_app_tokens_signing_key_kms_key_arn" ON "user_github_app_tokens" USING btree ("signing_key_kms_key_arn") WHERE "user_github_app_tokens"."signing_key_kms_key_arn" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
