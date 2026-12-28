COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_session_runs_session_active";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cloud_agent_session_runs_session_active" ON "cloud_agent_session_runs" USING btree ("cloud_agent_session_id") WHERE "cloud_agent_session_runs"."terminal_at" IS NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_container_usage_interval_open_actor_last_seen";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_container_usage_interval_open_actor_last_seen" ON "container_usage_interval" USING btree ("actor_type","actor_id","last_seen_at") WHERE "container_usage_interval"."status" = 'open';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_sending_claimed_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_sending_claimed_at" ON "security_finding_notifications" USING btree ("claimed_at") WHERE "security_finding_notifications"."status" = 'sending';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;