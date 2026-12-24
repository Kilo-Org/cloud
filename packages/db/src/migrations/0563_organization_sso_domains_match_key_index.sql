COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_sso_domains_match_key";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "IDX_organization_sso_domains_match_key" ON "organization_sso_domains" USING btree ((CASE WHEN octet_length("domain") <> length("domain") THEN lower(normalize("domain", NFKC) COLLATE "und-x-icu") ELSE normalize("domain", NFKC) END));--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;