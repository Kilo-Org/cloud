COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_security_audit_log_org_effective_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_security_audit_log_org_effective_at" ON "security_audit_log" USING btree ("owned_by_organization_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_security_audit_log_user_effective_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_security_audit_log_user_effective_at" ON "security_audit_log" USING btree ("owned_by_user_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
