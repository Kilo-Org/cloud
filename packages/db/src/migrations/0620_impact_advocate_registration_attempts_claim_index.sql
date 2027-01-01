COMMIT;
--> statement-breakpoint
SET statement_timeout = 0;
--> statement-breakpoint
SET lock_timeout = 0;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_impact_advocate_registration_attempts_claim_created_id";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_impact_advocate_registration_attempts_claim_created_id" ON "impact_advocate_registration_attempts" USING btree ("created_at","id") WHERE "impact_advocate_registration_attempts"."delivery_state" IN ('queued', 'sending', 'failed');
--> statement-breakpoint
RESET lock_timeout;
--> statement-breakpoint
RESET statement_timeout;
--> statement-breakpoint
BEGIN;
