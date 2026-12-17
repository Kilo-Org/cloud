COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_delivered_at_delivered";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_delivered_at_delivered" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_created_at_failed";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_created_at_failed" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = 'failed';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_delivered_at_delivered";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_delivered_at_delivered" ON "bouncer_credit_event_outbox" USING btree ("delivered_at") WHERE "bouncer_credit_event_outbox"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_credit_event_outbox_created_at_failed";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_credit_event_outbox_created_at_failed" ON "bouncer_credit_event_outbox" USING btree ("created_at") WHERE "bouncer_credit_event_outbox"."status" = 'failed';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_delivered_at_delivered";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_delivered_at_delivered" ON "bouncer_usage_event_outbox" USING btree ("delivered_at") WHERE "bouncer_usage_event_outbox"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_bouncer_usage_event_outbox_created_at_failed";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_bouncer_usage_event_outbox_created_at_failed" ON "bouncer_usage_event_outbox" USING btree ("created_at") WHERE "bouncer_usage_event_outbox"."status" = 'failed';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_delivered_at_delivered";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_delivered_at_delivered" ON "device_session_realtime_closes" USING btree ("delivered_at") WHERE "device_session_realtime_closes"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_created_at_failed";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_created_at_failed" ON "device_session_realtime_closes" USING btree ("created_at") WHERE "device_session_realtime_closes"."status" = 'failed';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
