SET LOCAL ROLE uts_owner;

-- Lock before deriving child rights without conferring unrestricted UPDATE of workflow grants.
CREATE FUNCTION uts.share_workflow_grant(p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM uts.workflow_grants WHERE id = p_id FOR SHARE)
$$;

-- The organization authority lock and hold are shared with legacy grant writers.
CREATE FUNCTION uts.workflow_organization_available(p_org uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT uts.organization_authority_unheld(p_org)
$$;

REVOKE ALL ON FUNCTION uts.share_workflow_grant(uuid),
  uts.workflow_organization_available(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.share_workflow_grant(uuid),
  uts.workflow_organization_available(uuid) TO uts_app;
GRANT SELECT ON uts.work_sources TO uts_app;
