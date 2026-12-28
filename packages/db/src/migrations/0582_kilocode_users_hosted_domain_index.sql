COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_hosted_domain";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_hosted_domain" ON "kilocode_users" USING btree ("hosted_domain") WHERE "kilocode_users"."hosted_domain" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;