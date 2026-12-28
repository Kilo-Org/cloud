COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_analysis_queue_due_owners_org";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_analysis_queue_due_owners_org" ON "security_analysis_queue" USING btree ("owned_by_organization_id",coalesce("next_retry_at", '-infinity'::timestamptz)) WHERE "security_analysis_queue"."queue_status" = 'queued' AND "security_analysis_queue"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_analysis_queue_due_owners_user";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_analysis_queue_due_owners_user" ON "security_analysis_queue" USING btree ("owned_by_user_id",coalesce("next_retry_at", '-infinity'::timestamptz)) WHERE "security_analysis_queue"."queue_status" = 'queued' AND "security_analysis_queue"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
