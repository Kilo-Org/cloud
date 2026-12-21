SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT (environment, generation), UPDATE (generation)
  ON uts.runtime_delegation_pepper_generations TO uts_app;
--> statement-breakpoint
GRANT SELECT (kid) ON uts.runtime_delegation_revoked_keys TO uts_app;
--> statement-breakpoint
GRANT SELECT (id, environment, work_grant_id, launch_scope, launch_issued_at, launch_kid,
  deadline, pepper_generation, revoked_at, automation_source), UPDATE (id)
  ON uts.bot_runtime_delegations TO uts_app;
--> statement-breakpoint

-- PostgreSQL requires UPDATE privilege for a row lock; these columns remain read-only to the app.
CREATE FUNCTION uts.deny_runtime_lock_column_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'runtime authority column is read-only' USING ERRCODE = '42501';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.deny_runtime_lock_column_update() FROM PUBLIC;
--> statement-breakpoint

CREATE TRIGGER runtime_pepper_generation_read_only
BEFORE UPDATE OF generation ON uts.runtime_delegation_pepper_generations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_has_role(current_user, 'uts_app', 'USAGE'))
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
--> statement-breakpoint

CREATE TRIGGER bot_runtime_lease_id_read_only
BEFORE UPDATE OF id ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_has_role(current_user, 'uts_app', 'USAGE'))
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
