COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_kilo_user_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_kilo_user_id" ON "device_session_realtime_closes" USING btree ("kilo_user_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_session_realtime_closes_device_session_latest";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_session_realtime_closes_device_session_latest" ON "device_session_realtime_closes" USING btree ("device_session_id","receiver","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "device_session_realtime_closes"."device_session_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
