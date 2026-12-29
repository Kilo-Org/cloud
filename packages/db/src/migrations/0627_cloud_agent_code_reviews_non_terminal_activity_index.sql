COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_non_terminal_activity_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_non_terminal_activity_at" ON "cloud_agent_code_reviews" USING btree (COALESCE("started_at", "updated_at", "created_at")) WHERE "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
