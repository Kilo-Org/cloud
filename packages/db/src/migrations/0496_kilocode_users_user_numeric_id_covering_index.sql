COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_user_numeric_id_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_user_numeric_id_id" ON "kilocode_users" USING btree ("user_numeric_id","id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
