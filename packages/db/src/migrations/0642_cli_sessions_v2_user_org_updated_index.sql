COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_user_org_top_level_updated";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_user_org_top_level_updated" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","updated_at" DESC NULLS FIRST) WHERE "cli_sessions_v2"."organization_id" IS NOT NULL AND "cli_sessions_v2"."parent_session_id" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
