COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_url_head_sha";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_url_head_sha" ON "github_branch_pull_requests" USING btree ("git_url","pr_head_sha") WHERE "github_branch_pull_requests"."pr_number" IS NOT NULL AND "github_branch_pull_requests"."pr_head_sha" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_pending_review_org";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_pending_review_org" ON "github_branch_pull_requests" USING btree ("owned_by_organization_id","review_decision_fetching_at") WHERE "github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_github_branch_prs_pending_review_user";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_github_branch_prs_pending_review_user" ON "github_branch_pull_requests" USING btree ("owned_by_user_id","review_decision_fetching_at") WHERE "github_branch_pull_requests"."review_decision_pending" = true AND "github_branch_pull_requests"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;