COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_active_created_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_active_created_id" ON "user_deletion_requests" USING btree ("created_at","id") WHERE "user_deletion_requests"."status" IN ('pending', 'in_progress', 'finalizing');--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_status_created_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_status_created_id" ON "user_deletion_requests" USING btree ("status","created_at","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_completed_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_completed_at" ON "user_deletion_requests" USING btree ("completed_at") WHERE "user_deletion_requests"."status" = 'completed';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_steps_attention_request_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_deletion_steps_attention_request_id" ON "user_deletion_steps" USING btree ("request_id","step_key") WHERE "user_deletion_steps"."status" IN ('needs_attention', 'manual_action_required') AND "user_deletion_steps"."step_key" <> 'csa_support_db';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_steps_rate_limited_request_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_user_deletion_steps_rate_limited_request_id" ON "user_deletion_steps" USING btree ("request_id") WHERE "user_deletion_steps"."step_key" <> 'csa_support_db' AND ("user_deletion_steps"."rate_limited_since" IS NOT NULL OR ("user_deletion_steps"."status" = 'retry_wait' AND "user_deletion_steps"."last_error_code" = 'rate_limited'));--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
