SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT UPDATE (id) ON uts.runtime_delegations TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.bot_runtime_delegations TO uts_app;
--> statement-breakpoint
GRANT UPDATE (id), DELETE ON uts.bot_runtime_stops TO uts_app;
--> statement-breakpoint

CREATE TRIGGER runtime_lease_id_read_only
BEFORE UPDATE OF id ON uts.runtime_delegations
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
--> statement-breakpoint
CREATE TRIGGER bot_runtime_stop_id_read_only
BEFORE UPDATE OF id ON uts.bot_runtime_stops
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
--> statement-breakpoint

-- Bot renew and stop share a lease ID; removing either live row would lose that authority history.
CREATE FUNCTION uts.deny_live_bot_runtime_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'live bot runtime authority cannot be deleted' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.deny_live_bot_runtime_delete() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER bot_runtime_live_lease_delete_guard
BEFORE DELETE ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.deadline > now())
EXECUTE FUNCTION uts.deny_live_bot_runtime_delete();
--> statement-breakpoint
CREATE TRIGGER bot_runtime_live_stop_delete_guard
BEFORE DELETE ON uts.bot_runtime_stops
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.expires_at > now())
EXECUTE FUNCTION uts.deny_live_bot_runtime_delete();
