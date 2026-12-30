COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "agent_briefing_snapshots_generation_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "agent_briefing_snapshots_generation_id" ON "agent_briefing_snapshots" USING btree ("generation_id") WHERE "agent_briefing_snapshots"."generation_id" is not null;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
