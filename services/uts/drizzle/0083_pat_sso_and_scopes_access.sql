SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Validate the NOT VALID checks added by 0082 under SHARE UPDATE EXCLUSIVE so live PAT reads and
-- writes keep running during the scan.
ALTER TABLE uts.personal_access_tokens VALIDATE CONSTRAINT personal_access_tokens_scopes_valid;
--> statement-breakpoint
ALTER TABLE uts.personal_access_tokens VALIDATE CONSTRAINT personal_access_tokens_scope_in_scopes;
--> statement-breakpoint
ALTER TABLE uts.personal_access_tokens VALIDATE CONSTRAINT personal_access_tokens_sso_shape;
--> statement-breakpoint

GRANT INSERT (account_id, name, token_hash, last_four, audience, scope, scopes, org_id,
  sso_organization_id, sso_connection_id, gate_pass_id, expires_at)
  ON uts.personal_access_tokens TO uts_app;
--> statement-breakpoint

-- Prevent raw uts_app inserts from forging arbitrary SSO provenance: when a PAT stamps WorkOS SSO
-- fields, the consumed Tier B gate pass must belong to a browser session whose protected WorkOS
-- organization and connection match verbatim.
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

-- Expanded PAT lookup returning multi-scope `scopes` (coalescing legacy rows to `ARRAY[scope]`)
-- and verified WorkOS SSO provenance (`sso_organization_id`). `uts.lookup_pat(bytea)` stays live
-- unchanged until Stage 4 retires it after rollout.
CREATE FUNCTION uts.lookup_pat_v2(p_token_hash bytea)
RETURNS TABLE (
  pat_id uuid,
  account_id text,
  audience text,
  scope text,
  scopes text[],
  org_id uuid,
  sso_organization_id text,
  expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    pat.id,
    pat.account_id,
    pat.audience,
    pat.scope,
    COALESCE(pat.scopes, ARRAY[pat.scope::text]),
    pat.org_id,
    pat.sso_organization_id,
    pat.expires_at
  FROM uts.personal_access_tokens AS pat
  JOIN uts.accounts AS account ON account.id = pat.account_id
  WHERE pat.token_hash = $1
    AND pat.status = 'active'
    AND pat.expires_at > statement_timestamp()
    AND account.status = 'active'
$$;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.lookup_pat_v2(bytea) TO uts_pat;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lookup_pat_v2(bytea) FROM PUBLIC;
--> statement-breakpoint

-- Acquire SHARE ROW EXCLUSIVE with bounded NOWAIT retries before installing the trigger so live
-- PAT creates and revocations never queue behind DDL.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.personal_access_tokens IN SHARE ROW EXCLUSIVE MODE NOWAIT;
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
CREATE TRIGGER personal_access_tokens_sso_provenance
  BEFORE INSERT ON uts.personal_access_tokens
  FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_pat_sso_provenance();
