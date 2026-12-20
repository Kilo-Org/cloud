COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_open_sla_due_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_org_open_sla_due_at" ON "security_findings" USING btree ("owned_by_organization_id","sla_due_at","id") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = 'open' AND "security_findings"."sla_due_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_open_sla_due_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_user_open_sla_due_at" ON "security_findings" USING btree ("owned_by_user_id","sla_due_at","id") WHERE "security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = 'open' AND "security_findings"."sla_due_at" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_finding_notifications_pending_created_at_id";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_finding_notifications_pending_created_at_id" ON "security_finding_notifications" USING btree ("created_at","id") WHERE "security_finding_notifications"."status" = 'pending';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
