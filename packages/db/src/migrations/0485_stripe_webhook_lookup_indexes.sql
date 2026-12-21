COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilocode_users_stripe_customer_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilocode_users_stripe_customer_id" ON "kilocode_users" USING btree ("stripe_customer_id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organizations_stripe_customer_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organizations_stripe_customer_id" ON "organizations" USING btree ("stripe_customer_id") WHERE "organizations"."stripe_customer_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_payment_methods_stripe_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_payment_methods_stripe_id" ON "payment_methods" USING btree ("stripe_id");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
