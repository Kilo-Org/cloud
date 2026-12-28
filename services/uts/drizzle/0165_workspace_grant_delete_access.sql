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

-- Sidebar grants clamp expires_at to browser_sessions.expires_at while revocations and
-- cross-session renewals key off immutable parent_binding->>'deadline'. Keep rows until both
-- expires_at and parent_binding.deadline have elapsed so ended grants cannot be resurrected and
-- un-ended grants keep their parent_binding immutability through parent.deadline.
CREATE FUNCTION uts.guard_workspace_sidebar_grant_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent_deadline timestamptz;
BEGIN
  IF jsonb_typeof(OLD.parent_binding -> 'deadline') = 'number' THEN
    parent_deadline := to_timestamp((OLD.parent_binding ->> 'deadline')::double precision);
  ELSE
    parent_deadline := OLD.expires_at + interval '24 hours';
  END IF;
  IF OLD.expires_at > now() OR parent_deadline > now() THEN
    RAISE EXCEPTION 'live workspace sidebar grant cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_workspace_sidebar_grant_delete() FROM PUBLIC;
--> statement-breakpoint

-- Prevent uts_app from backdating expires_at or repointing browser_session_id to an inactive,
-- expired, or foreign browser session (which would bypass the delete guard via ON DELETE CASCADE).
CREATE FUNCTION uts.guard_workspace_sidebar_grant_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  session_expires_at timestamptz;
  parent_deadline timestamptz;
BEGIN
  IF NEW.browser_session_id IS DISTINCT FROM OLD.browser_session_id
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    SELECT expires_at INTO session_expires_at
    FROM uts.browser_sessions
    WHERE id = NEW.browser_session_id
      AND account_id = OLD.account_id
      AND status = 'active'
      AND expires_at > now()
      AND idle_expires_at > now();
    IF session_expires_at IS NULL THEN
      RAISE EXCEPTION 'workspace sidebar grant update requires an active browser session of the same account'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
      IF jsonb_typeof(OLD.parent_binding -> 'deadline') = 'number' THEN
        parent_deadline := to_timestamp((OLD.parent_binding ->> 'deadline')::double precision);
        IF NEW.expires_at IS DISTINCT FROM least(parent_deadline, date_trunc('second', session_expires_at)) THEN
          RAISE EXCEPTION 'workspace sidebar grant expiry must match its active session and parent deadline bound'
            USING ERRCODE = '23514';
        END IF;
      ELSE
        RAISE EXCEPTION 'workspace sidebar grant expiry cannot be changed without a numeric parent deadline'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_workspace_sidebar_grant_update() FROM PUBLIC;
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
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_workspace_sidebar_grant_delete();
--> statement-breakpoint
CREATE TRIGGER workspace_sidebar_grant_update_guard
BEFORE UPDATE OF browser_session_id, expires_at ON uts.workspace_sidebar_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_workspace_sidebar_grant_update();
--> statement-breakpoint

GRANT DELETE ON uts.worktree_runtime_grants TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.workspace_sidebar_grants TO uts_app;
