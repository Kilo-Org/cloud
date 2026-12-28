COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_fixed_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_org_fixed_at" ON "security_findings" USING btree ("owned_by_organization_id","fixed_at" DESC NULLS LAST) WHERE "security_findings"."status" = 'fixed' AND "security_findings"."fixed_at" IS NOT NULL AND "security_findings"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_fixed_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_user_fixed_at" ON "security_findings" USING btree ("owned_by_user_id","fixed_at" DESC NULLS LAST) WHERE "security_findings"."status" = 'fixed' AND "security_findings"."fixed_at" IS NOT NULL AND "security_findings"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
