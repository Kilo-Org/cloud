COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_delivered_purge";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_delivered_purge" ON "analytics_event_outbox" USING btree ("delivered_at") WHERE "analytics_event_outbox"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_analytics_event_outbox_failed_purge";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_analytics_event_outbox_failed_purge" ON "analytics_event_outbox" USING btree ("created_at") WHERE "analytics_event_outbox"."status" = 'failed';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
