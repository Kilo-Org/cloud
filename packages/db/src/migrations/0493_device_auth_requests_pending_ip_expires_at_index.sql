COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_device_auth_requests_pending_ip_expires_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_device_auth_requests_pending_ip_expires_at" ON "device_auth_requests" USING btree ("ip_address","expires_at") WHERE "device_auth_requests"."status" = 'pending' AND "device_auth_requests"."ip_address" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
