CREATE TABLE "organization_service_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kilo_user_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "UQ_organization_service_accounts_kilo_user_id" UNIQUE("kilo_user_id"),
	CONSTRAINT "CHK_organization_service_accounts_status" CHECK ("organization_service_accounts"."status" IN ('active', 'suspended')),
	CONSTRAINT "CHK_organization_service_accounts_name_len" CHECK (char_length("organization_service_accounts"."name") BETWEEN 1 AND 100)
);
--> statement-breakpoint
ALTER TABLE "organization_service_accounts" ADD CONSTRAINT "organization_service_accounts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_service_accounts" ADD CONSTRAINT "organization_service_accounts_kilo_user_id_kilocode_users_id_fk" FOREIGN KEY ("kilo_user_id") REFERENCES "public"."kilocode_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_organization_service_accounts_org_id" ON "organization_service_accounts" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "IDX_organization_service_accounts_org_active" ON "organization_service_accounts" USING btree ("organization_id") WHERE "organization_service_accounts"."deleted_at" IS NULL;