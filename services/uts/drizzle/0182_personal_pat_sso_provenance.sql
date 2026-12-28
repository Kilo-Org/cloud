SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Extend PAT SSO provenance guard so non-null WorkOS SSO provenance on either an organization-bound
-- or personal PAT (`org_id IS NULL`) must match either the gate pass's active browser session or an
-- active refresh grant on the gate pass's device session.
CREATE OR REPLACE FUNCTION uts.guard_pat_sso_provenance() RETURNS trigger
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
    WHERE pass.id = NEW.gate_pass_id
      AND pass.account_id = NEW.account_id
      AND (
        EXISTS (
          SELECT 1
          FROM uts.browser_sessions AS bs
          WHERE bs.id = pass.browser_session_id
            AND bs.account_id = NEW.account_id
            AND bs.status = 'active'
            AND bs.sso_organization_id = NEW.sso_organization_id
            AND bs.sso_connection_id = NEW.sso_connection_id
        )
        OR EXISTS (
          SELECT 1
          FROM uts.refresh_grants AS rg
          WHERE rg.device_session_id = pass.device_session_id
            AND rg.account_id = NEW.account_id
            AND rg.status = 'active'
            AND rg.selected_sso_organization = NEW.sso_organization_id
            AND rg.selected_sso_connection = NEW.sso_connection_id
        )
      )
  ) THEN
    RAISE EXCEPTION 'PAT SSO provenance must match the gate pass session'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_pat_sso_provenance() FROM PUBLIC;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on personal_access_tokens with bounded NOWAIT retries so live PAT
-- lookups, creates, and revocations never queue behind DDL.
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
ALTER TABLE "uts"."personal_access_tokens" DROP CONSTRAINT "personal_access_tokens_sso_shape";--> statement-breakpoint
ALTER TABLE "uts"."personal_access_tokens" ADD CONSTRAINT "personal_access_tokens_sso_shape" CHECK ((((sso_organization_id IS NULL) AND (sso_connection_id IS NULL)) OR ((sso_organization_id IS NOT NULL) AND (sso_connection_id IS NOT NULL)))) NOT VALID;
