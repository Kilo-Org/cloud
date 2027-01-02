COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_organization_id_created_at";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_organization_id_created_at" ON "organization_audit_logs" USING btree ("organization_id","created_at");
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
