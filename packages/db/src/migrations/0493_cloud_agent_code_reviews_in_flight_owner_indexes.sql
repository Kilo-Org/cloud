COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_in_flight_org_status_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_in_flight_org_status_created_at" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_cloud_agent_code_reviews_in_flight_user_status_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_cloud_agent_code_reviews_in_flight_user_status_created_at" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
