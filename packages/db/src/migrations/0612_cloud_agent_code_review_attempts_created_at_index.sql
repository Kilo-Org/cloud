COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_review_attempts_created_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_review_attempts_created_at" ON "cloud_agent_code_review_attempts" USING btree ("created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
