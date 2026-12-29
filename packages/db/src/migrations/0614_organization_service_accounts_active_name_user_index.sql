COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_service_accounts_org_active_name_user";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_service_accounts_org_active_name_user" ON "organization_service_accounts" USING btree ("organization_id","name","kilo_user_id") WHERE "organization_service_accounts"."status" = 'active' AND "organization_service_accounts"."deleted_at" IS NULL;
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
