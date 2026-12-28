COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_internal_bots";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_internal_bots" ON "kilocode_users" USING btree ("id") WHERE "kilocode_users"."id" LIKE 'bot-internal-%';
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
