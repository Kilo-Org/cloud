COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilo_pass_org_agreements_parent_created";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilo_pass_org_agreements_parent_created" ON "kilo_pass_org_agreements" USING btree ("parent_organization_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilo_pass_org_issuance_snapshots_container_window";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilo_pass_org_issuance_snapshots_container_window" ON "kilo_pass_org_issuance_snapshots" USING btree ("allocation_container_organization_id","window_end","qualifying_spend_starts_at");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_kilo_pass_org_issuance_snapshots_pending_repair";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_kilo_pass_org_issuance_snapshots_pending_repair" ON "kilo_pass_org_issuance_snapshots" USING btree ("window_end") WHERE "kilo_pass_org_issuance_snapshots"."bonus_mode" = 'after_base' AND "kilo_pass_org_issuance_snapshots"."bonus_unlocked_at" IS NULL AND "kilo_pass_org_issuance_snapshots"."repair_completed_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
