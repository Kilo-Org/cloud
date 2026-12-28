COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_lower_account_login";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_lower_account_login" ON "platform_integrations" USING btree (lower("platform_account_login"),"id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_login" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_platform_inst_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_platform_inst_id" ON "platform_integrations" USING btree ("platform_installation_id","id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_installation_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_account_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_account_id" ON "platform_integrations" USING btree ("platform_account_id","id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."platform_account_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_app_installations_lower_account_login";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_app_installations_lower_account_login" ON "github_app_installations" USING btree (lower("account_login")) WHERE "github_app_installations"."account_login" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_app_installations_account_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_app_installations_account_id" ON "github_app_installations" USING btree ("account_id") WHERE "github_app_installations"."account_id" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
