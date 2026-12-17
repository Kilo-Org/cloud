COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "idx_web_browser_continuations_retirement_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_web_browser_continuations_retirement_due" ON "web_browser_continuations" USING btree (("facts" ->> 'environment'),("facts" ->> 'retryAt'),"expires_at") WHERE starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:');--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
