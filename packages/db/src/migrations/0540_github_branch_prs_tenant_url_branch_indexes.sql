COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_org_url_branch";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_org_url_branch" ON "github_branch_pull_requests" USING btree ("owned_by_organization_id","git_url","git_branch") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_user_url_branch";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_user_url_branch" ON "github_branch_pull_requests" USING btree ("owned_by_user_id","git_url","git_branch") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;