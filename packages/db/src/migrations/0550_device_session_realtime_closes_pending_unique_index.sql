COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_device_session_realtime_closes_pending_close";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_device_session_realtime_closes_pending_close" ON "device_session_realtime_closes" USING btree ("receiver","kilo_user_id",coalesce("device_session_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "device_session_realtime_closes"."status" = 'pending';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_device_session_realtime_closes_active_close";--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
