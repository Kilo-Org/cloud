COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_blocked_reason";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_blocked_reason" ON "kilocode_users" USING btree ("blocked_reason") WHERE "kilocode_users"."blocked_reason" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
