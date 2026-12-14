SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The mint repairs an org-bound grant whose consent predates the proof columns: the app fills the
-- proof once from the creation session, exactly as the consent insert does.
GRANT UPDATE (sso_connection_id, sso_organization_id) ON uts.workflow_grants TO uts_app;
