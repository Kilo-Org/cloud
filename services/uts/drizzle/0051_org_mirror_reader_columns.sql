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
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_workos_shape" CHECK (((workos_organization_id IS NULL) OR (workos_connection_id IS NOT NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_flows" ADD CONSTRAINT "sign_in_flows_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (COALESCE(workos_connection_id, (sso_connection_id)::text) IS NOT NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_workos_id_check" CHECK (((workos_connection_id IS NULL) OR ((length(workos_connection_id) >= 1) AND (length(workos_connection_id) <= 255)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."sign_in_methods" ADD CONSTRAINT "sign_in_methods_sso_shape" CHECK (((provider = 'workos'::uts.sign_in_provider) = (COALESCE(workos_connection_id, (sso_connection_id)::text) IS NOT NULL))) NOT VALID;
