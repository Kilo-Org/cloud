COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_claude_billing_connections_connection_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_claude_billing_connections_connection_id" ON "claude_billing_connections" USING btree ("connection_id") WHERE "claude_billing_connections"."connection_id" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_reason_covering";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_reason_covering" ON "kilocode_users" USING btree ("blocked_reason","blocked_by_kilo_user_id","blocked_at","updated_at") WHERE "kilocode_users"."blocked_reason" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_code_indexing_manifest_org_project_path_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_code_indexing_manifest_org_project_path_created" ON "code_indexing_manifest" USING btree ("organization_id","project_id","file_path","created_at");
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_code_indexing_manifest_org_project_branch_created";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_code_indexing_manifest_org_project_branch_created" ON "code_indexing_manifest" USING btree ("organization_id","project_id","git_branch","created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
