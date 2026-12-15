SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Validate the NOT VALID checks added by 0082 under SHARE UPDATE EXCLUSIVE so live PAT reads and
-- writes keep running during the scan. No stronger lock is acquired in this migration.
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
