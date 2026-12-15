COMMIT;
--> statement-breakpoint
-- The server default statement_timeout cancels a concurrent build on a busy table.
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under this name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_app_installations_custom_app_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_app_installations_custom_app_id" ON "github_app_installations" USING btree ("github_custom_app_id") WHERE "github_app_installations"."github_custom_app_id" IS NOT NULL;--> statement-breakpoint
-- A cancelled build leaves an INVALID index under this name; drop it so a retry rebuilds it.
DROP INDEX CONCURRENTLY IF EXISTS "UQ_platform_integrations_custom_github_installation";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_platform_integrations_custom_github_installation" ON "platform_integrations" USING btree ("github_installation_id") WHERE "platform_integrations"."platform" = 'github' AND "platform_integrations"."github_app_type" = 'custom' AND "platform_integrations"."github_disconnected_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
