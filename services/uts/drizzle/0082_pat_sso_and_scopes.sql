SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on personal_access_tokens with bounded NOWAIT retries so live PAT
-- lookups and creates never queue behind DDL. Plain `text[]` avoids a PG 17 domain-coercion heap
-- rewrite; the CHECK constraints are added NOT VALID here and validated in 0082 under SHARE UPDATE
-- EXCLUSIVE.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.personal_access_tokens IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "scopes" text[];--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "sso_organization_id" text;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD COLUMN "sso_connection_id" text;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_scopes_valid" CHECK (((scopes IS NULL) OR uts.is_scope_set(scopes))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_scope_in_scopes" CHECK (((scopes IS NULL) OR ((scope)::text = ANY (scopes)))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_sso_shape" CHECK ((((sso_organization_id IS NULL) AND (sso_connection_id IS NULL)) OR ((org_id IS NOT NULL) AND (sso_organization_id IS NOT NULL) AND (sso_connection_id IS NOT NULL)))) NOT VALID;
