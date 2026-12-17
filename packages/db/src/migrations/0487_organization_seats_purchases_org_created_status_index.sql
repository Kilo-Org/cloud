COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_seats_org_id_created_at_status";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_seats_org_id_created_at_status" ON "organization_seats_purchases" USING btree ("organization_id","created_at" DESC NULLS FIRST,"subscription_status");--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;