COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_details_email";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_details_email" ON "organization_audit_logs" USING btree (("details"->>'email')) WHERE "organization_audit_logs"."details"->>'email' IS NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_details_emails";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_details_emails" ON "organization_audit_logs" USING gin (("details"->'emails')) WHERE jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
