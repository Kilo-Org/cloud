-- The generated `DROP INDEX` takes ACCESS EXCLUSIVE on the busy "microdollar_usage", so it is
-- dropped concurrently outside Drizzle's transaction instead, as in 0413.
COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_abuse_classification";--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
