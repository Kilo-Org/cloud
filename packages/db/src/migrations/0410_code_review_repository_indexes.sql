COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_code_reviews_webhook_integration_repo_pr_sha_identity";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_code_reviews_active_provider_publisher_identity";
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_code_reviews_webhook_integration_repo_pr_sha_identity" ON "cloud_agent_code_reviews" USING btree ("platform_integration_id","repo_full_name","pr_number","head_sha",(CASE WHEN "platform" = 'gitlab' THEN COALESCE("provider_repository_id", '') ELSE '' END)) WHERE "cloud_agent_code_reviews"."manual_config" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_code_reviews_active_provider_publisher_identity" ON "cloud_agent_code_reviews" USING btree ("platform_integration_id","repo_full_name","pr_number",(CASE WHEN "platform" = 'gitlab' THEN COALESCE("provider_repository_id", '') ELSE '' END)) WHERE "cloud_agent_code_reviews"."platform_integration_id" IS NOT NULL
        AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')
        AND ("cloud_agent_code_reviews"."manual_config" IS NULL OR "cloud_agent_code_reviews"."manual_config"->>'outputMode' = 'provider');
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;