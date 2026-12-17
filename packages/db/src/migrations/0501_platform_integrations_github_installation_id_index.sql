COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_github_installation_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_github_installation_id" ON "platform_integrations" USING btree ("github_installation_id") WHERE "platform_integrations"."github_installation_id" is not null;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
