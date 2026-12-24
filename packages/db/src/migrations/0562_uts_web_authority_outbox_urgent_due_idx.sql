COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_urgent_due_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_urgent_due_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("due_at","operation_id") WHERE NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL AND "web_uts_authority"."uts_web_authority_outbox"."kind" = 'revoke' AND "web_uts_authority"."uts_web_authority_outbox"."body"->>'reason' IN ('account_deleted', 'access_block');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;