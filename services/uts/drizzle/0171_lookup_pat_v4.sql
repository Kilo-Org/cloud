SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Expanded PAT lookup returning the account's primary email alongside the v3 fields so personal
-- PAT lookups do not need a second accounts query. `uts.lookup_pat_v3(bytea)` stays live
-- unchanged so deployed workers parsing its strict row schema keep working during rollout.
CREATE FUNCTION uts.lookup_pat_v4(p_token_hash bytea)
RETURNS TABLE (
  pat_id uuid,
  account_id text,
  audience text,
  scope text,
  scopes text[],
  org_id uuid,
  sso_organization_id text,
  sso_connection_id text,
  expires_at timestamptz,
  primary_email text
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
    pat.expires_at,
    account.primary_email::text AS primary_email
  FROM uts.personal_access_tokens AS pat
  JOIN uts.accounts AS account ON account.id = pat.account_id
  WHERE pat.token_hash = $1
    AND pat.status = 'active'
    AND pat.expires_at > statement_timestamp()
    AND account.status = 'active'
$$;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.lookup_pat_v4(bytea) TO uts_pat;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.lookup_pat_v4(bytea) FROM PUBLIC;
