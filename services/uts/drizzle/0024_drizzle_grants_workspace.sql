SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT, INSERT, UPDATE (id) ON uts.worktree_runtime_grants TO uts_app;
--> statement-breakpoint
GRANT SELECT (id), INSERT ON uts.worktree_runtime_grant_revocations TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (browser_session_id, subject_issued_at, subject_kid, expires_at, ended_at)
  ON uts.workspace_sidebar_grants TO uts_app;
--> statement-breakpoint

CREATE TRIGGER worktree_runtime_grant_id_read_only
BEFORE UPDATE OF id ON uts.worktree_runtime_grants
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
--> statement-breakpoint

CREATE FUNCTION uts.check_worktree_retirement_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || NEW.id::text, 0));
  IF EXISTS (SELECT 1 FROM uts.worktree_runtime_grants WHERE id = NEW.id AND binding IS DISTINCT FROM NEW.binding) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_worktree_retirement_binding() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER worktree_retirement_binding
BEFORE INSERT ON uts.worktree_runtime_grant_revocations
FOR EACH ROW EXECUTE FUNCTION uts.check_worktree_retirement_binding();
--> statement-breakpoint

-- A worktree tombstone must revoke previously issued bearers with the same grant ID.
CREATE FUNCTION uts.guard_worktree_retirement_feed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('workflow_grant', NEW.id::text, now() + interval '20 minutes')
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_worktree_retirement_feed() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER worktree_retirement_revocation_feed
BEFORE INSERT ON uts.worktree_runtime_grant_revocations
FOR EACH ROW EXECUTE FUNCTION uts.guard_worktree_retirement_feed();
--> statement-breakpoint

CREATE FUNCTION uts.check_worktree_issue_not_retired() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:' || NEW.id::text, 0));
  IF EXISTS (SELECT 1 FROM uts.worktree_runtime_grant_revocations WHERE id = NEW.id) THEN
    RAISE EXCEPTION 'worktree grant is already retired' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_worktree_issue_not_retired() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER worktree_issue_not_retired
BEFORE INSERT ON uts.worktree_runtime_grants
FOR EACH ROW EXECUTE FUNCTION uts.check_worktree_issue_not_retired();
--> statement-breakpoint

CREATE FUNCTION uts.guard_sidebar_end() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'ended sidebar grants cannot be changed' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sidebar_end() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER workspace_sidebar_end_immutable
BEFORE UPDATE ON uts.workspace_sidebar_grants
FOR EACH ROW WHEN (OLD.ended_at IS NOT NULL AND NEW IS DISTINCT FROM OLD)
EXECUTE FUNCTION uts.guard_sidebar_end();
