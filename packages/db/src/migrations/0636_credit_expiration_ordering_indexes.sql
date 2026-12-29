COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_next_credit_expiration_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_next_credit_expiration_at_id" ON "kilocode_users" USING btree ("next_credit_expiration_at","id") WHERE "kilocode_users"."next_credit_expiration_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_next_credit_expiration_at_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_next_credit_expiration_at_id" ON "organizations" USING btree ("next_credit_expiration_at","id") WHERE "organizations"."next_credit_expiration_at" IS NOT NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
