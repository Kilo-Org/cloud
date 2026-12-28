CREATE TABLE "organization_sso_domains" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_kilo_user_id" text,
	CONSTRAINT "UQ_organization_sso_domains_domain" UNIQUE("domain"),
	CONSTRAINT "organization_sso_domains_normalized_check" CHECK ("organization_sso_domains"."domain" = lower(btrim("organization_sso_domains"."domain")) AND length("organization_sso_domains"."domain") > 0)
);
--> statement-breakpoint
ALTER TABLE "organization_sso_domains" ADD CONSTRAINT "organization_sso_domains_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "IDX_organization_sso_domains_organization_id" ON "organization_sso_domains" USING btree ("organization_id");--> statement-breakpoint
DO $$
DECLARE
  duplicate_domain text;
BEGIN
  SELECT lower(btrim(sso_domain)) INTO duplicate_domain
  FROM organizations
  WHERE deleted_at IS NULL
    AND sso_domain IS NOT NULL
    AND length(btrim(sso_domain)) > 0
  GROUP BY lower(btrim(sso_domain))
  HAVING count(*) > 1
  LIMIT 1;

  IF duplicate_domain IS NOT NULL THEN
    RAISE EXCEPTION 'Multiple live organizations claim the SSO domain %', duplicate_domain;
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO "organization_sso_domains" ("organization_id", "domain")
SELECT id, lower(btrim(sso_domain))
FROM organizations
WHERE deleted_at IS NULL
  AND sso_domain IS NOT NULL
  AND length(btrim(sso_domain)) > 0;
