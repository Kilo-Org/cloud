SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT, INSERT, DELETE ON uts.runtime_delegations TO uts_app;
--> statement-breakpoint
GRANT SELECT (pepper_tag), INSERT (id, environment, work_grant_id, launch_scope, launch_issued_at,
  launch_kid, deadline, pepper_generation, pepper_tag, automation_source), UPDATE (revoked_at)
  ON uts.bot_runtime_delegations TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON uts.bot_runtime_stops TO uts_app;
--> statement-breakpoint

-- A retired lease cannot be reopened, including by direct app-role writes.
CREATE FUNCTION uts.deny_bot_runtime_reopening() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'runtime lease retirement is immutable'
    USING ERRCODE = '23514', CONSTRAINT = 'bot_runtime_retirement_immutable';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.deny_bot_runtime_reopening() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER bot_runtime_retirement_immutable
BEFORE UPDATE OF revoked_at ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
EXECUTE FUNCTION uts.deny_bot_runtime_reopening();
--> statement-breakpoint

-- Every newly retired lease must appear in the revocation feed in the same transaction.
CREATE FUNCTION uts.feed_retired_bot_runtime_lease() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('workflow_grant', NEW.id::text, now() + interval '20 minutes')
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.feed_retired_bot_runtime_lease() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER bot_runtime_retirement_feed
AFTER UPDATE OF revoked_at ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
EXECUTE FUNCTION uts.feed_retired_bot_runtime_lease();
