SET LOCAL ROLE uts_owner;

GRANT INSERT (org_id, workos_connection_id, workos_organization_id),
  UPDATE (org_id, workos_organization_id, status, updated_at) ON uts.sso_connections TO uts_app;
GRANT INSERT (org_id, domain, status, verified_at) ON uts.sso_domains TO uts_app;
GRANT INSERT (org_id, enforcement, event_version, updated_at),
  UPDATE (enforcement, event_version, updated_at) ON uts.org_sso_policies TO uts_app;
GRANT SELECT, INSERT, UPDATE (state, effect) ON uts.web_organization_authority_holds TO uts_app;
GRANT SELECT, INSERT ON uts.web_organization_authority_domains TO uts_app;
GRANT SELECT (operation_id, operation, target, feed_entries),
  INSERT (operation_id, operation, target, source_version, expires_at, feed_entries)
  ON uts.subject_operations TO uts_app;
GRANT SELECT (subject, state) ON uts.authority_holds TO uts_app;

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
CREATE TRIGGER org_sso_policies_guard_version BEFORE UPDATE OF event_version ON uts.org_sso_policies
FOR EACH ROW EXECUTE FUNCTION uts.guard_sso_policy_version();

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
CREATE TRIGGER sso_connections_guard_owner BEFORE UPDATE OF org_id ON uts.sso_connections
FOR EACH ROW EXECUTE FUNCTION uts.guard_active_sso_connection_owner();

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
CREATE TRIGGER web_organization_holds_guard_lifecycle
BEFORE INSERT OR UPDATE ON uts.web_organization_authority_holds
FOR EACH ROW EXECUTE FUNCTION uts.guard_organization_hold_lifecycle();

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
CREATE TRIGGER web_organization_authority_domains_guard_release
BEFORE DELETE ON uts.web_organization_authority_domains
FOR EACH ROW EXECUTE FUNCTION uts.guard_organization_domain_release();

-- PostgreSQL requires UPDATE privilege for a share lock. Keep these account and
-- membership rows non-writable by the app role.
CREATE FUNCTION uts.lock_live_selected_sso(text, uuid, text, text, uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM uts.sso_connections AS connection
  JOIN uts.org_memberships AS member ON member.org_id = connection.org_id
  JOIN uts.accounts AS account ON account.id = member.account_id
  WHERE connection.org_id = $2 AND connection.workos_connection_id = $3
    AND connection.workos_organization_id = $4 AND connection.selected_sso_activation = $5
    AND connection.status = 'active' AND member.account_id = $1 AND member.status = 'active'
    AND account.status = 'active'
  FOR SHARE OF connection, member, account NOWAIT;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION uts.lock_live_selected_sso(text, uuid, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.lock_live_selected_sso(text, uuid, text, text, uuid) TO uts_app;

-- A sync may withdraw domains only for one organization. The app does not
-- receive a table-wide DELETE privilege to perform that operation.
CREATE FUNCTION uts.prune_sso_domains(p_org uuid, p_domains text[]) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  WITH removed AS (
    DELETE FROM uts.sso_domains
    WHERE org_id = p_org AND p_domains IS NOT NULL
      AND (status <> 'verified' OR domain <> ALL (p_domains))
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;
REVOKE ALL ON FUNCTION uts.prune_sso_domains(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.prune_sso_domains(uuid, text[]) TO uts_app;

CREATE FUNCTION uts.release_organization_authority_domains(p_intent uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM uts.web_organization_authority_domains WHERE intent_id = p_intent
$$;
REVOKE ALL ON FUNCTION uts.release_organization_authority_domains(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.release_organization_authority_domains(uuid) TO uts_app;
