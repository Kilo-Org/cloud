SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Catch-up: copy the text ids of every row written before the triggers above existed. The reads
-- now use the text ids, so a row missed here would lose its authority.
UPDATE uts.sign_in_methods AS method SET workos_connection_id = connection.workos_connection_id
  FROM uts.sso_connections AS connection
  WHERE method.sso_connection_id = connection.id AND method.workos_connection_id IS NULL;
--> statement-breakpoint
UPDATE uts.sign_in_flows AS flow SET workos_connection_id = connection.workos_connection_id,
  workos_organization_id = connection.workos_organization_id, app_organization_id = connection.org_id
  FROM uts.sso_connections AS connection
  WHERE flow.sso_connection_id = connection.id AND flow.workos_connection_id IS NULL;
--> statement-breakpoint

-- The checks 0051 added as NOT VALID: this scan takes only SHARE UPDATE EXCLUSIVE, so reads and
-- writes keep running while it proves every existing row.
ALTER TABLE uts.sign_in_flows VALIDATE CONSTRAINT sign_in_flows_workos_shape;
--> statement-breakpoint
ALTER TABLE uts.sign_in_flows VALIDATE CONSTRAINT sign_in_flows_sso_shape;
--> statement-breakpoint
ALTER TABLE uts.sign_in_methods VALIDATE CONSTRAINT sign_in_methods_workos_id_check;
--> statement-breakpoint
ALTER TABLE uts.sign_in_methods VALIDATE CONSTRAINT sign_in_methods_sso_shape;
