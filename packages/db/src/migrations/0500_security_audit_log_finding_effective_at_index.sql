COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_security_audit_log_finding_effective_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_security_audit_log_finding_effective_at" ON "security_audit_log" USING btree ("finding_id",coalesce("occurred_at", "created_at")) WHERE "security_audit_log"."finding_id" IS NOT NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
