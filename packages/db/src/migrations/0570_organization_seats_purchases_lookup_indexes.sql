COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_seats_org_ended_expires_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_seats_org_ended_expires_at" ON "organization_seats_purchases" USING btree ("organization_id","expires_at" DESC NULLS FIRST) WHERE "organization_seats_purchases"."subscription_status" = 'ended';--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_seats_org_sub_active_created_at";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_seats_org_sub_active_created_at" ON "organization_seats_purchases" USING btree ("organization_id","subscription_stripe_id","created_at" DESC NULLS FIRST) WHERE "organization_seats_purchases"."subscription_status" <> 'ended';--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
