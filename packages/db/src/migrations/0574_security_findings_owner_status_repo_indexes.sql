COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_status_repo";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_org_status_repo" ON "security_findings" USING btree ("owned_by_organization_id","status","repo_full_name") WHERE "security_findings"."status" = 'open' AND "security_findings"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_status_repo";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_user_status_repo" ON "security_findings" USING btree ("owned_by_user_id","status","repo_full_name") WHERE "security_findings"."status" = 'open' AND "security_findings"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
