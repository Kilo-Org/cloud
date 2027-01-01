COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_pending_created_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_pending_created_at" ON "security_finding_notifications" USING btree ("created_at","id") WHERE "security_finding_notifications"."status" = 'pending';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
