ALTER TABLE "uts"."device_codes" ADD COLUMN "org_id" uuid;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD COLUMN "selected_sso_connection" text;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD COLUMN "selected_sso_organization" text;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD COLUMN "selected_sso_activation" uuid;--> statement-breakpoint
ALTER TABLE "uts"."device_codes" ADD CONSTRAINT "device_codes_selected_sso_shape" CHECK ((((num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 3) OR ((org_id IS NOT NULL) AND (status = ANY (ARRAY['approved'::uts.device_code_status, 'consumed'::uts.device_code_status])) AND (num_nulls(selected_sso_connection, selected_sso_organization, selected_sso_activation) = 0))) AND (((client_id)::text !~~ 'https://%'::text) OR (org_id IS NULL))));--> statement-breakpoint
