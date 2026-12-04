SET LOCAL ROLE uts_owner;

GRANT UPDATE (status, consumed_at, denied_audited_at) ON uts.tickets TO uts_app;
GRANT INSERT (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, web_session_id, grant_id) ON uts.tickets TO uts_app;
GRANT INSERT (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, user_agent,
  client_ip, asn, country, city, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
  sso_connection_id, sso_organization_id) ON uts.browser_sessions TO uts_app;
GRANT UPDATE (last_seen_at, idle_expires_at, denied_audited_at, handle_hash, handle_issued_at,
  handle_auth_time, handle_amr, status, revoked_at, revoke_reason, sso_connection_id,
  sso_organization_id, selected_sso_activation) ON uts.browser_sessions TO uts_app;
GRANT INSERT (jkt, jti, expires_at) ON uts.dpop_proofs TO uts_app;
GRANT UPDATE (status, revoked_at, revoke_reason) ON uts.device_sessions TO uts_app;
GRANT SELECT, INSERT ON uts.runtime_handles, uts.preview_sessions TO uts_app;
GRANT UPDATE (credential_hash, binding, expires_at) ON uts.runtime_handles TO uts_app;

GRANT EXECUTE ON FUNCTION
  uts.subject_revoked_since(text, timestamptz),
  uts.org_requirement_met(uuid, uts.membership_status, uts.sso_enforcement, uts.auth_method[]),
  uts.role_allows_scopes(text[], uts.org_role),
  uts.select_token_scopes(text[], text[], text[]),
  uts.scopes_need_step_up(text[]),
  uts.scope_audiences(text[]),
  uts.scope_org_roles(text)
TO uts_app;

CREATE FUNCTION uts.guard_consumed_ticket() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'consumed' AND (NEW.status, NEW.consumed_at) IS DISTINCT FROM (OLD.status, OLD.consumed_at) THEN
    RAISE EXCEPTION 'a consumed ticket cannot reopen' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tickets_no_reopen BEFORE UPDATE OF status, consumed_at ON uts.tickets
FOR EACH ROW EXECUTE FUNCTION uts.guard_consumed_ticket();

CREATE FUNCTION uts.guard_runtime_handle_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'a runtime handle cannot be extended' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER runtime_handle_no_extend BEFORE UPDATE OF expires_at ON uts.runtime_handles
FOR EACH ROW EXECUTE FUNCTION uts.guard_runtime_handle_expiry();

REVOKE ALL ON FUNCTION uts.guard_consumed_ticket(), uts.guard_runtime_handle_expiry() FROM PUBLIC;

CREATE FUNCTION uts.feed_browser_session_end() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('session', NEW.id::text, now() + interval '20 minutes')
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION uts.feed_browser_session_end() FROM PUBLIC;

CREATE TRIGGER browser_session_end_feed AFTER UPDATE OF status ON uts.browser_sessions
FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.feed_browser_session_end();
