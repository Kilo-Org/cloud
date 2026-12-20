SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Expanded PAT lookup carrying the originating WorkOS SSO connection id alongside the existing
-- columns so PAT verification re-checks the connection against live WorkOS authority.
-- `uts.lookup_pat_v2(bytea)` stays live unchanged until rollout completes.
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
