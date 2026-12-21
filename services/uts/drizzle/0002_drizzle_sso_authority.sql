SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT INSERT (org_id, workos_connection_id, workos_organization_id),
  UPDATE (org_id, workos_organization_id, status, updated_at) ON uts.sso_connections TO uts_app;
--> statement-breakpoint
GRANT INSERT (org_id, domain, status, verified_at), DELETE ON uts.sso_domains TO uts_app;
--> statement-breakpoint
GRANT INSERT (org_id, enforcement, event_version, updated_at),
  UPDATE (enforcement, event_version, updated_at) ON uts.org_sso_policies TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (state, effect) ON uts.web_organization_authority_holds TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON uts.web_organization_authority_domains TO uts_app;
--> statement-breakpoint
GRANT UPDATE (account_id) ON uts.org_memberships TO uts_app;
--> statement-breakpoint
GRANT UPDATE (id) ON uts.accounts TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_sso_policy_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.event_version < OLD.event_version THEN
    RAISE EXCEPTION 'organization policy version cannot regress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER org_sso_policies_guard_version BEFORE UPDATE OF event_version ON uts.org_sso_policies
FOR EACH ROW EXECUTE FUNCTION uts.guard_sso_policy_version();
--> statement-breakpoint

CREATE FUNCTION uts.guard_active_sso_connection_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'active organization connection cannot change owner' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sso_connections_guard_owner BEFORE UPDATE OF org_id ON uts.sso_connections
FOR EACH ROW EXECUTE FUNCTION uts.guard_active_sso_connection_owner();
--> statement-breakpoint

CREATE FUNCTION uts.guard_organization_hold_lifecycle() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.state <> 'prepared') OR
     (TG_OP = 'UPDATE' AND (OLD.state <> 'prepared' OR NEW.state = 'prepared')) THEN
    RAISE EXCEPTION 'invalid organization hold transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER web_organization_holds_guard_lifecycle
BEFORE INSERT OR UPDATE ON uts.web_organization_authority_holds
FOR EACH ROW EXECUTE FUNCTION uts.guard_organization_hold_lifecycle();
--> statement-breakpoint

CREATE FUNCTION uts.guard_organization_domain_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.web_organization_authority_holds
    WHERE intent_id = OLD.intent_id AND state = 'prepared') THEN
    RAISE EXCEPTION 'prepared organization hold cannot release reservations' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER web_organization_authority_domains_guard_release
BEFORE DELETE ON uts.web_organization_authority_domains
FOR EACH ROW EXECUTE FUNCTION uts.guard_organization_domain_release();
--> statement-breakpoint

-- These immutable column grants exist solely to permit row locks.
CREATE FUNCTION uts.reject_identity_row_reassignment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'identity row owner cannot be changed' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
CREATE TRIGGER org_memberships_immutable_account
BEFORE UPDATE OF account_id ON uts.org_memberships
FOR EACH ROW EXECUTE FUNCTION uts.reject_identity_row_reassignment();
--> statement-breakpoint
CREATE TRIGGER accounts_immutable_id
BEFORE UPDATE OF id ON uts.accounts
FOR EACH ROW EXECUTE FUNCTION uts.reject_identity_row_reassignment();
--> statement-breakpoint

CREATE FUNCTION uts.guard_sso_domain_withdrawal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- The existing owner functions keep their original locking protocol.
  IF current_user = 'uts_owner' THEN RETURN OLD; END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      hashtextextended('uts.organization:' || OLD.org_id::text, 0),
      CASE WHEN OLD.status = 'verified' THEN hashtextextended('uts.sso_domain:' || OLD.domain, 0) END
    ]) AS required(key)
    WHERE required.key IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM pg_locks AS lock
      WHERE lock.locktype = 'advisory' AND lock.pid = pg_backend_pid()
        AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND lock.objsubid = 1 AND lock.mode = 'ExclusiveLock' AND lock.granted
        AND lock.classid::bigint = ((required.key >> 32) & 4294967295)
        AND lock.objid::bigint = (required.key & 4294967295)
    )
  ) THEN
    RAISE EXCEPTION 'organization domain withdrawal requires authority locks' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sso_domains_guard_withdrawal
BEFORE DELETE ON uts.sso_domains
FOR EACH ROW EXECUTE FUNCTION uts.guard_sso_domain_withdrawal();
