COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_cloud_agent_code_reviews_webhook_integration_repo_pr_sha";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_cloud_agent_code_reviews_active_provider_publisher";
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;