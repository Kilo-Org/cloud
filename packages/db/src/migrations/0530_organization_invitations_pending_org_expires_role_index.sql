COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_invitations_pending_org_expires_role";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_invitations_pending_org_expires_role" ON "organization_invitations" USING btree ("organization_id","expires_at","role") WHERE "organization_invitations"."accepted_at" IS NULL;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
