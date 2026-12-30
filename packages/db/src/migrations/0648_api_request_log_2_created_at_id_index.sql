COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_api_request_log_2_created_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_api_request_log_2_created_at_id" ON "api_request_log_2" USING btree ("created_at","id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
