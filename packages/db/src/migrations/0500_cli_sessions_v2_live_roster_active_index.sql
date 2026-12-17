COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_live_roster_active";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_live_roster_active" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","live_roster_lease_expires_at") WHERE "cli_sessions_v2"."live_roster_claim_incarnation" is not null;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
