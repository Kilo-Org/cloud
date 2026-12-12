CREATE TABLE "bitbucket_code_review_grants" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"grant_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"platform_integration_id" uuid NOT NULL,
	"workspace_uuid" uuid NOT NULL,
	"kilo_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "bitbucket_code_review_grants" ADD CONSTRAINT "bitbucket_code_review_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bitbucket_code_review_grants" ADD CONSTRAINT "bitbucket_code_review_grants_platform_integration_id_platform_integrations_id_fk" FOREIGN KEY ("platform_integration_id") REFERENCES "public"."platform_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bitbucket_code_review_grants" ADD CONSTRAINT "bitbucket_code_review_grants_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_bitbucket_code_review_grants_grant" ON "bitbucket_code_review_grants" USING btree ("grant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_bitbucket_code_review_grants_live_integration" ON "bitbucket_code_review_grants" USING btree ("platform_integration_id") WHERE "bitbucket_code_review_grants"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "IDX_bitbucket_code_review_grants_organization" ON "bitbucket_code_review_grants" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "IDX_bitbucket_code_review_grants_user" ON "bitbucket_code_review_grants" USING btree ("kilo_user_id");