SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Expanded PAT lookup returning multi-scope `scopes`, verified WorkOS SSO provenance
-- (`sso_organization_id`) and the WorkOS connection the PAT was minted under
-- (`sso_connection_id`). `uts.lookup_pat_v2(bytea)` stays live unchanged so deployed workers
-- parsing its strict row schema keep working during rollout.
CREATE FUNCTION uts.lookup_pat_v3(p_token_hash bytea)
RETURNS TABLE (
  pat_id uuid,
  account_id text,
  audience text,
  scope text,
  scopes text[],
  org_id uuid,
  sso_organization_id text,
  sso_connection_id text,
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
    pat.sso_connection_id,
    pat.expires_at
  FROM uts.personal_access_tokens AS pat
  JOIN uts.accounts AS account ON account.id = pat.account_id
  WHERE pat.token_hash = $1
    AND pat.status = 'active'
    AND pat.expires_at > statement_timestamp()
    AND account.status = 'active'
$$;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.lookup_pat_v3(bytea) TO uts_pat;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lookup_pat_v3(bytea) FROM PUBLIC;
