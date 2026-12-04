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

-- Owner routines already record the enclosing event; a direct revocation needs its own audit.
CREATE FUNCTION uts.check_workflow_grant_revocation_audited() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.event_type = 'ai.kilo.uts.workflow_grant.revoked'
      AND audit.account_id = NEW.account_id
      AND (audit.event #>> '{data,attributes,grantId}' = NEW.id::text
        OR audit.event #> '{data,attributes,grantIds}' @> jsonb_build_array(NEW.id::text))
  ) THEN
    RAISE EXCEPTION 'workflow grant revocation must write its audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_grant_revocation_audited';
  END IF;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION uts.check_workflow_grant_revocation_audited() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER workflow_grant_revocation_audited
AFTER UPDATE OF status ON uts.workflow_grants DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'revoked' AND current_user <> 'uts_owner')
EXECUTE FUNCTION uts.check_workflow_grant_revocation_audited();

GRANT UPDATE (status, revoked_at) ON uts.workflow_grants TO uts_app;

-- A derived grant and its source must be inserted together; an orphan grant could mint unbound.
CREATE FUNCTION uts.insert_bound_work_source_child(
  p_root uuid, p_environment text, p_actor text, p_scope text, p_kind text, p_target text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  root_row record;
  child_id uuid;
BEGIN
  SELECT grant_row.account_id, grant_row.purpose, grant_row.org_id, grant_row.client_id,
    source.audience, source.principal, source.sso_connection_id, source.sso_organization_id
  INTO root_row
  FROM uts.workflow_grants AS grant_row
  JOIN uts.work_sources AS source ON source.grant_id = grant_row.id
  WHERE grant_row.id = p_root AND grant_row.status = 'active'
    AND grant_row.requesting_workload = p_actor AND p_scope = ANY(grant_row.allowed_scopes)
    AND source.kind = 'root' AND source.environment = p_environment
  FOR UPDATE OF grant_row;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO uts.workflow_grants (account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id)
  VALUES (root_row.account_id, root_row.purpose, p_actor, root_row.client_id, ARRAY[p_scope], root_row.org_id)
  RETURNING id INTO child_id;
  INSERT INTO uts.work_sources (
    grant_id, environment, kind, audience, target, principal, sso_connection_id, sso_organization_id,
    parent_grant_id, derivation_scope
  ) VALUES (child_id, p_environment, p_kind, root_row.audience, p_target, root_row.principal,
    root_row.sso_connection_id, root_row.sso_organization_id, p_root, p_scope);
  PERFORM uts.write_audit_event(
    p_environment, 'ai.kilo.uts.workflow_grant.created', 3002, 1, 'success', NULL,
    root_row.account_id, jsonb_build_object('grantId', child_id, 'parentGrantId', p_root,
      'purpose', root_row.purpose, 'requestingWorkload', p_actor, 'org', root_row.org_id,
      'scopes', to_jsonb(ARRAY[p_scope]))
  );
  RETURN child_id;
END
$$;

REVOKE ALL ON FUNCTION uts.insert_bound_work_source_child(uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.insert_bound_work_source_child(uuid, text, text, text, text, text) TO uts_app;
