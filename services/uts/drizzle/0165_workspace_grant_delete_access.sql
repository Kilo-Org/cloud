SET LOCAL ROLE uts_owner;
--> statement-breakpoint

CREATE FUNCTION uts.deny_live_workspace_grant_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'live workspace grant cannot be deleted' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.deny_live_workspace_grant_delete() FROM PUBLIC;
--> statement-breakpoint

-- Acquire the CREATE TRIGGER locks on the live tables with `NOWAIT` inside a savepointed retry
-- loop so the migration never queues ahead of writers that run with a 1-second `lock_timeout`.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.worktree_runtime_grants, uts.workspace_sidebar_grants
        IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint

CREATE TRIGGER worktree_runtime_grant_live_delete_guard
BEFORE DELETE ON uts.worktree_runtime_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.deadline > now())
EXECUTE FUNCTION uts.deny_live_workspace_grant_delete();
--> statement-breakpoint
CREATE TRIGGER workspace_sidebar_grant_live_delete_guard
BEFORE DELETE ON uts.workspace_sidebar_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.expires_at > now())
EXECUTE FUNCTION uts.deny_live_workspace_grant_delete();
--> statement-breakpoint

GRANT DELETE ON uts.worktree_runtime_grants TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.workspace_sidebar_grants TO uts_app;
