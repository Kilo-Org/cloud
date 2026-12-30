COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "UQ_organizations_live_sales_demo_bool_per_owner";
--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "UQ_organizations_live_sales_demo_bool_per_owner" ON "organizations" USING btree ("created_by_kilo_user_id") WHERE COALESCE("organizations"."settings"->'is_sales_demo' = 'true'::jsonb, false) AND "organizations"."deleted_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
