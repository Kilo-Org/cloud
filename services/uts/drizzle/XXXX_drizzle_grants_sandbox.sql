SET LOCAL ROLE uts_owner;

-- Keep the legacy row lock without opening membership writes to the mint role.
CREATE FUNCTION uts.lock_sandbox_mint_membership(p_account_id text, p_org_id uuid)
RETURNS TABLE (status uts.membership_status, role uts.org_role)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT membership.status, membership.role
  FROM uts.org_memberships AS membership
  WHERE membership.org_id = p_org_id AND membership.account_id = p_account_id
  FOR SHARE
$$;

REVOKE ALL ON FUNCTION uts.lock_sandbox_mint_membership(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.lock_sandbox_mint_membership(text, uuid) TO uts_app;
GRANT SELECT ON uts.retired_sandbox_sessions TO uts_app;
