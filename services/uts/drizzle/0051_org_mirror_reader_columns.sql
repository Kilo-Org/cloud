ALTER TABLE "uts"."sign_in_flows" DROP CONSTRAINT "sign_in_flows_sso_shape";--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" DROP CONSTRAINT "sign_in_methods_sso_shape";--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" DROP CONSTRAINT "sign_in_flows_sso_connection_id_fkey";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" DROP CONSTRAINT "sign_in_methods_sso_connection_id_fkey";
--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD COLUMN "workos_connection_id" text;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD COLUMN "workos_organization_id" text;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD COLUMN "app_organization_id" uuid;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD COLUMN "workos_connection_id" text;--> statement-breakpoint
CREATE INDEX "sign_in_methods_workos_connection_idx" ON "uts"."sign_in_methods" USING btree ("workos_connection_id") WHERE (workos_connection_id IS NOT NULL);--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_workos_shape" CHECK (((workos_organization_id IS NULL) OR (workos_connection_id IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (coalesce(workos_connection_id, sso_connection_id::text) IS NOT NULL)));--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_workos_id_check" CHECK (((workos_connection_id IS NULL) OR ((length(workos_connection_id) >= 1) AND (length(workos_connection_id) <= 255))));--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (coalesce(workos_connection_id, sso_connection_id::text) IS NOT NULL)));--> statement-breakpoint

-- Backfill the text ids from the organization mirror before the worker stops writing the uuid.
-- The mirror stays readable until PR 4, so this is the one chance to copy them.
UPDATE uts.sign_in_methods m SET workos_connection_id = c.workos_connection_id
  FROM uts.sso_connections c WHERE m.sso_connection_id = c.id AND m.workos_connection_id IS NULL;
--> statement-breakpoint
UPDATE uts.sign_in_flows f SET workos_connection_id = c.workos_connection_id,
  workos_organization_id = c.workos_organization_id, app_organization_id = c.org_id
  FROM uts.sso_connections c WHERE f.sso_connection_id = c.id AND f.workos_connection_id IS NULL;
