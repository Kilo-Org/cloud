SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Prevent raw uts_app inserts from forging arbitrary SSO provenance: when a PAT stamps WorkOS SSO
-- fields, the consumed Tier B gate pass must belong to a browser session whose WorkOS organization
-- and connection match verbatim (the same verified session provenance UTS uses for interactive SSO
-- bearer minting).
CREATE FUNCTION uts.guard_pat_sso_provenance() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.sso_organization_id IS NULL AND NEW.sso_connection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM uts.gate_passes AS pass
    JOIN uts.browser_sessions AS bs
      ON bs.id = pass.browser_session_id
      AND bs.account_id = NEW.account_id
      AND bs.status = 'active'
      AND bs.sso_organization_id = NEW.sso_organization_id
      AND bs.sso_connection_id = NEW.sso_connection_id
    WHERE pass.id = NEW.gate_pass_id
      AND pass.account_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'PAT SSO provenance must match the gate pass browser session'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_pat_sso_provenance() FROM PUBLIC;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on personal_access_tokens with bounded NOWAIT retries so live PAT
-- lookups, creates, and revocations never queue behind DDL. Plain `text[]` avoids a PG 17
-- domain-coercion heap rewrite; the CHECK constraints are added NOT VALID here and validated in
-- 0083 under SHARE UPDATE EXCLUSIVE. Installing the trigger inside this metadata-only transaction
-- ensures no stronger lock is needed in 0083 and the trigger is live before 0083 grants INSERT.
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
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_sso_shape" CHECK ((((sso_organization_id IS NULL) AND (sso_connection_id IS NULL)) OR ((org_id IS NOT NULL) AND (sso_organization_id IS NOT NULL) AND (sso_connection_id IS NOT NULL)))) NOT VALID;--> statement-breakpoint
CREATE TRIGGER personal_access_tokens_sso_provenance
  BEFORE INSERT ON uts.personal_access_tokens
  FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_pat_sso_provenance();
