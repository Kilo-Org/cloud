COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_code_indexing_manifest_org_project_branch_path_hash";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_code_indexing_manifest_org_project_branch_path_hash" ON "code_indexing_manifest" USING btree ("organization_id","project_id","git_branch","file_path","file_hash","total_lines","total_ai_lines");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
