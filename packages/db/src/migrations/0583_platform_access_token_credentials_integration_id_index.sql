COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_platform_access_token_credentials_platform_integration_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_platform_access_token_credentials_platform_integration_id" ON "platform_access_token_credentials" USING btree ("platform_integration_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
