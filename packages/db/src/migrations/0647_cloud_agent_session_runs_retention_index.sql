COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_session_runs_session_retention_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_session_runs_session_retention_at" ON "cloud_agent_session_runs" USING btree ("cloud_agent_session_id",coalesce("queued_at", "terminal_at") DESC);
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
