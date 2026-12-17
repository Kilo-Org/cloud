COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_retired_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_retired_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization'));--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_readiness_blocking_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_readiness_blocking_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;