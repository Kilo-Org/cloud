COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bitbucket_code_review_grants_platform_integration_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bitbucket_code_review_grants_platform_integration_id" ON "bitbucket_code_review_grants" USING btree ("platform_integration_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
