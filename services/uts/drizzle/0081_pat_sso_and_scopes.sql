ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "scopes" "uts"."scope_set";--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "sso_organization_id" text;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "sso_connection_id" text;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_scope_in_scopes" CHECK (((scopes IS NULL) OR ((scope)::text = ANY ((scopes)::text[]))));--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_sso_shape" CHECK ((((sso_organization_id IS NULL) AND (sso_connection_id IS NULL)) OR ((org_id IS NOT NULL) AND (sso_organization_id IS NOT NULL) AND (sso_connection_id IS NOT NULL))));