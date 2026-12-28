COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_pending_claim";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_pending_claim" ON "analytics_event_outbox" USING btree ("created_at","id") WHERE "analytics_event_outbox"."status" = 'pending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_distinct_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_distinct_id" ON "analytics_event_outbox" USING btree ("distinct_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_pending_claim";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_pending_claim" ON "bouncer_credit_event_outbox" USING btree ("created_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'pending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_sending_reclaim";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_sending_reclaim" ON "bouncer_credit_event_outbox" USING btree ("claimed_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'sending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_sending_reclaim";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_sending_reclaim" ON "bouncer_usage_event_outbox" USING btree ("claimed_at","id") WHERE "bouncer_usage_event_outbox"."status" = 'sending';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
