COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_pending_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_pending_due" ON "device_session_realtime_closes" USING btree (coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "device_session_realtime_closes"."status" = 'pending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_sending_claimed_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_sending_claimed_at" ON "device_session_realtime_closes" USING btree ("claimed_at") WHERE "device_session_realtime_closes"."status" = 'sending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_delivered_purge";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_delivered_purge" ON "device_session_realtime_closes" USING btree ("delivered_at") WHERE "device_session_realtime_closes"."status" = 'delivered';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_failed_purge";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_failed_purge" ON "device_session_realtime_closes" USING btree ("created_at") WHERE "device_session_realtime_closes"."status" = 'failed';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;