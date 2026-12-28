COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_memberships_org_role_user";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_memberships_org_role_user" ON "organization_memberships" USING btree ("organization_id","role","kilo_user_id");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
