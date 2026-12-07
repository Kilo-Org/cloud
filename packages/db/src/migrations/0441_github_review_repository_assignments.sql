CREATE TABLE "github_review_repository_assignments" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"github_installation_id" uuid NOT NULL,
	"repository_id" bigint NOT NULL,
	"organization_id" uuid NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "github_review_repository_assignments" ADD CONSTRAINT "github_review_repository_assignments_github_installation_id_github_app_installations_id_fk" FOREIGN KEY ("github_installation_id") REFERENCES "public"."github_app_installations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_review_repository_assignments" ADD CONSTRAINT "github_review_repository_assignments_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_github_review_repository_assignments_installation_repository" ON "github_review_repository_assignments" USING btree ("github_installation_id","repository_id");--> statement-breakpoint
CREATE INDEX "IDX_github_review_repository_assignments_organization_id" ON "github_review_repository_assignments" USING btree ("organization_id");