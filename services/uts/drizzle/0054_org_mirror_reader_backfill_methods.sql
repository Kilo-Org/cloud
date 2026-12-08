SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- Catch-up, methods after the flows: the callback's own lock order. The row an old worker wrote
-- before the fill trigger existed keeps its authority once the text id is copied here.
UPDATE uts.sign_in_methods AS method SET workos_connection_id = connection.workos_connection_id
  FROM uts.sso_connections AS connection
  WHERE method.sso_connection_id = connection.id AND method.workos_connection_id IS NULL;
--> statement-breakpoint

-- The checks 0051 added as NOT VALID: this scan takes only SHARE UPDATE EXCLUSIVE, so reads and
-- writes keep running while it proves every existing row.
ALTER TABLE uts.sign_in_methods VALIDATE CONSTRAINT sign_in_methods_workos_id_check;
--> statement-breakpoint
ALTER TABLE uts.sign_in_methods VALIDATE CONSTRAINT sign_in_methods_sso_shape;
