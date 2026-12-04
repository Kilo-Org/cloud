SET LOCAL ROLE uts_owner;

-- The organization authority lock and hold are shared with legacy grant writers.
CREATE FUNCTION uts.workflow_organization_available(p_org uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT uts.organization_authority_unheld(p_org)
$$;

REVOKE ALL ON FUNCTION uts.workflow_organization_available(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.workflow_organization_available(uuid) TO uts_app;
GRANT SELECT ON uts.work_sources TO uts_app;

-- Make the feed entry unavoidable for every revocation; old writers' inserts are idempotent.
CREATE FUNCTION uts.guard_workflow_grant_revocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'revoked' AND (
    NEW.status IS DISTINCT FROM OLD.status OR NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
  ) THEN
    RAISE EXCEPTION 'workflow grant revocation is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_grant_revocation_immutable';
  END IF;
  IF OLD.status = 'active' AND NEW.status = 'revoked' THEN
    INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
    VALUES ('workflow_grant', NEW.id::text, now() + interval '20 minutes')
    ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION uts.guard_workflow_grant_revocation() FROM PUBLIC;
CREATE TRIGGER workflow_grant_revocation_guard
AFTER UPDATE OF status, revoked_at ON uts.workflow_grants
FOR EACH ROW EXECUTE FUNCTION uts.guard_workflow_grant_revocation();

GRANT UPDATE (status, revoked_at) ON uts.workflow_grants TO uts_app;
