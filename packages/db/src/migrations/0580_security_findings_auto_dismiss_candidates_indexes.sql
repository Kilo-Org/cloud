COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_auto_dismiss_candidates";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_org_auto_dismiss_candidates" ON "security_findings" USING btree ("owned_by_organization_id","id") WHERE "security_findings"."status" = 'open' AND "security_findings"."analysis_status" = 'completed' AND ("security_findings"."analysis"->'triage'->>'suggestedAction') = 'dismiss' AND "security_findings"."owned_by_organization_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_auto_dismiss_candidates";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_security_findings_user_auto_dismiss_candidates" ON "security_findings" USING btree ("owned_by_user_id","id") WHERE "security_findings"."status" = 'open' AND "security_findings"."analysis_status" = 'completed' AND ("security_findings"."analysis"->'triage'->>'suggestedAction') = 'dismiss' AND "security_findings"."owned_by_user_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
