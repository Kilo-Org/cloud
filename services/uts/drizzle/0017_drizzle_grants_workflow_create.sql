SET LOCAL ROLE uts_owner;
--> statement-breakpoint

ALTER TABLE uts.workflow_grants ADD COLUMN source_bound boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE uts.workflow_grants AS grant_row SET source_bound = true
WHERE EXISTS (SELECT 1 FROM uts.work_sources AS source WHERE source.grant_id = grant_row.id);
--> statement-breakpoint

CREATE FUNCTION uts.check_workflow_source_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  checked_grant uuid;
BEGIN
  IF TG_TABLE_NAME = 'workflow_grants' THEN
    checked_grant := NEW.id;
  ELSE
    checked_grant := NEW.grant_id;
  END IF;
  IF NOT EXISTS (
    SELECT FROM uts.workflow_grants AS grant_row
    WHERE grant_row.id = checked_grant
    AND grant_row.source_bound = EXISTS (
      SELECT FROM uts.work_sources AS source WHERE source.grant_id = grant_row.id
    )
  ) THEN
    RAISE EXCEPTION 'workflow grant and work source binding disagree'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_source_binding';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.check_workflow_source_binding() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_grant_source_binding
AFTER INSERT ON uts.workflow_grants DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_workflow_source_binding();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER work_source_grant_binding
AFTER INSERT ON uts.work_sources DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_workflow_source_binding();
--> statement-breakpoint

-- A grant cannot become visible without the audit event for its creation.
CREATE FUNCTION uts.check_workflow_creation_audited() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM uts.audit_events AS audit
    WHERE audit.created_at = now() AND audit.txid = pg_current_xact_id()
      AND audit.shard = ANY(ARRAY[0, 1, 2, 3, 4, 5, 6, 7]::smallint[])
      AND audit.event_type = 'ai.kilo.uts.workflow_grant.created'
      AND audit.account_id = NEW.account_id
      AND audit.event #>> '{data,attributes,grantId}' = NEW.id::text
  ) THEN
    RAISE EXCEPTION 'workflow grant creation must write its audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'workflow_grant_creation_audited';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.check_workflow_creation_audited() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER workflow_grant_creation_audited
AFTER INSERT ON uts.workflow_grants DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.check_workflow_creation_audited();
--> statement-breakpoint

GRANT INSERT (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, source_bound)
  ON uts.workflow_grants TO uts_app;
--> statement-breakpoint
GRANT INSERT (grant_id, environment, kind, audience, target, principal, sso_connection_id,
  sso_organization_id, parent_grant_id, derivation_scope) ON uts.work_sources TO uts_app;
