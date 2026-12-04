SET LOCAL ROLE uts_owner;

GRANT SELECT (subject, state) ON uts.authority_holds TO uts_app;
GRANT UPDATE (denied_audited_at) ON uts.refresh_grants TO uts_app;

-- Row locks need UPDATE privilege; none of these identifiers may change under an app login.
GRANT UPDATE (id) ON uts.accounts, uts.sso_connections TO uts_app;
GRANT UPDATE (account_id) ON uts.org_memberships TO uts_app;
CREATE TRIGGER account_runtime_lock_only
BEFORE UPDATE OF id ON uts.accounts
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
CREATE TRIGGER sso_connection_runtime_lock_only
BEFORE UPDATE OF id ON uts.sso_connections
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();
CREATE TRIGGER org_membership_runtime_lock_only
BEFORE UPDATE OF account_id ON uts.org_memberships
FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.deny_runtime_lock_column_update();

GRANT SELECT, INSERT, DELETE ON uts.runtime_delegations TO uts_app;
GRANT SELECT (pepper_tag), INSERT (id, environment, work_grant_id, launch_scope, launch_issued_at,
  launch_kid, deadline, pepper_generation, pepper_tag, automation_source), UPDATE (revoked_at)
  ON uts.bot_runtime_delegations TO uts_app;
GRANT SELECT, INSERT ON uts.bot_runtime_stops TO uts_app;

-- A retired lease cannot be reopened, including by direct app-role writes.
CREATE FUNCTION uts.deny_bot_runtime_reopening() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'runtime lease retirement is immutable'
    USING ERRCODE = '23514', CONSTRAINT = 'bot_runtime_retirement_immutable';
END
$$;
REVOKE ALL ON FUNCTION uts.deny_bot_runtime_reopening() FROM PUBLIC;
CREATE TRIGGER bot_runtime_retirement_immutable
BEFORE UPDATE OF revoked_at ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
EXECUTE FUNCTION uts.deny_bot_runtime_reopening();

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
REVOKE ALL ON FUNCTION uts.feed_retired_bot_runtime_lease() FROM PUBLIC;
CREATE TRIGGER bot_runtime_retirement_feed
AFTER UPDATE OF revoked_at ON uts.bot_runtime_delegations
FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
EXECUTE FUNCTION uts.feed_retired_bot_runtime_lease();
