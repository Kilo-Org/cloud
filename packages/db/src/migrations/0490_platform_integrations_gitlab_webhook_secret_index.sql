COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_integrations_gitlab_webhook_secret";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_integrations_gitlab_webhook_secret" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE "platform_integrations"."platform" = 'gitlab' AND ("platform_integrations"."metadata"->>'webhook_secret') IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
