COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_sso_domains_domain_nfkc";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_sso_domains_domain_nfkc" ON "organization_sso_domains" USING btree (lower(normalize("domain", NFKC)));--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
