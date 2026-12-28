COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_discord_legacy_account_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_discord_legacy_account_id" ON "platform_integrations" USING btree ("platform_account_id","id") WHERE "platform_integrations"."platform" = 'discord' AND "platform_integrations"."platform_installation_id" IS NULL AND "platform_integrations"."platform_account_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
