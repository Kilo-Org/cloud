COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_review_attempts_analytics_completed_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_review_attempts_analytics_completed_at" ON "cloud_agent_code_review_attempts" USING btree ("completed_at","code_review_id","attempt_number","id") WHERE "cloud_agent_code_review_attempts"."status" = 'completed' AND "cloud_agent_code_review_attempts"."analytics_enabled_at_dispatch" IS TRUE AND "cloud_agent_code_review_attempts"."completed_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
