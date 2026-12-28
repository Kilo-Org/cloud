SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT UPDATE (status, consumed_at, denied_audited_at) ON uts.tickets TO uts_app;
--> statement-breakpoint
GRANT INSERT (ticket_hash, purpose, audience, account_id, resource, expires_at, client_id, org_id, web_session_id, grant_id) ON uts.tickets TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, user_agent,
  client_ip, asn, country, city, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
  sso_connection_id, sso_organization_id) ON uts.browser_sessions TO uts_app;
--> statement-breakpoint
GRANT UPDATE (last_seen_at, idle_expires_at, denied_audited_at, handle_hash, handle_issued_at,
  handle_auth_time, handle_amr, status, revoked_at, revoke_reason, sso_connection_id,
  sso_organization_id, selected_sso_activation, cleanup_kept_at) ON uts.browser_sessions TO uts_app;
--> statement-breakpoint
GRANT INSERT (jkt, jti, expires_at) ON uts.dpop_proofs TO uts_app;
--> statement-breakpoint
GRANT UPDATE (status, revoked_at, revoke_reason) ON uts.device_sessions TO uts_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON uts.runtime_handles, uts.preview_sessions TO uts_app;
--> statement-breakpoint
GRANT UPDATE (credential_hash, binding, expires_at) ON uts.runtime_handles TO uts_app;
--> statement-breakpoint

GRANT DELETE ON uts.browser_sessions, uts.tickets TO uts_app;
--> statement-breakpoint

CREATE FUNCTION uts.guard_ticket_retention() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at >= now() - interval '1 hour' THEN
    RAISE EXCEPTION 'a retained ticket cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER tickets_guard_retention BEFORE DELETE ON uts.tickets
FOR EACH ROW WHEN (pg_trigger_depth() = 0 AND current_user <> 'uts_owner' AND pg_has_role(current_user, 'uts_app', 'USAGE'))
EXECUTE FUNCTION uts.guard_ticket_retention();
--> statement-breakpoint

CREATE FUNCTION uts.guard_browser_session_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF greatest(least(OLD.idle_expires_at, OLD.expires_at, coalesce(OLD.revoked_at, 'infinity')),
      coalesce(OLD.cleanup_kept_at, '-infinity')) >= now() - interval '1 day'
    OR EXISTS (
      SELECT 1 FROM uts.gate_passes AS pass WHERE pass.browser_session_id = OLD.id AND (
        EXISTS (SELECT 1 FROM uts.passkey_credentials AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.personal_access_tokens AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.org_bot_keys AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.ci_trust_policies AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.third_party_consents AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.device_codes AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.sign_in_methods AS row WHERE row.gate_pass_id = pass.id)
        OR EXISTS (SELECT 1 FROM uts.sign_in_flows AS row WHERE row.gate_pass_id = pass.id)
      )
    ) THEN
    RAISE EXCEPTION 'a retained browser session cannot be deleted' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER browser_sessions_guard_retention BEFORE DELETE ON uts.browser_sessions
FOR EACH ROW WHEN (pg_trigger_depth() = 0 AND current_user <> 'uts_owner' AND pg_has_role(current_user, 'uts_app', 'USAGE'))
EXECUTE FUNCTION uts.guard_browser_session_retention();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.guard_ticket_retention(), uts.guard_browser_session_retention() FROM PUBLIC;
--> statement-breakpoint

CREATE FUNCTION uts.guard_browser_session_retention_clock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.idle_expires_at < OLD.idle_expires_at
    OR (OLD.status = 'active' AND NEW.status = 'revoked' AND NEW.revoked_at IS DISTINCT FROM now())
    OR (OLD.status = 'revoked' AND (NEW.revoked_at, NEW.revoke_reason) IS DISTINCT FROM (OLD.revoked_at, OLD.revoke_reason))
    OR (NEW.cleanup_kept_at IS DISTINCT FROM OLD.cleanup_kept_at AND NEW.cleanup_kept_at IS DISTINCT FROM now())
  THEN
    RAISE EXCEPTION 'a browser session retention clock cannot be backdated' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER browser_sessions_guard_retention_clock
BEFORE UPDATE OF idle_expires_at, status, revoked_at, revoke_reason, cleanup_kept_at ON uts.browser_sessions
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_has_role(current_user, 'uts_app', 'USAGE'))
EXECUTE FUNCTION uts.guard_browser_session_retention_clock();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.guard_browser_session_retention_clock() FROM PUBLIC;
--> statement-breakpoint

CREATE FUNCTION uts.guard_consumed_ticket() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'consumed' AND (NEW.status, NEW.consumed_at) IS DISTINCT FROM (OLD.status, OLD.consumed_at) THEN
    RAISE EXCEPTION 'a consumed ticket cannot reopen' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER tickets_no_reopen BEFORE UPDATE OF status, consumed_at ON uts.tickets
FOR EACH ROW EXECUTE FUNCTION uts.guard_consumed_ticket();
--> statement-breakpoint

CREATE FUNCTION uts.guard_runtime_handle_expiry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'a runtime handle cannot be extended' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER runtime_handle_no_extend BEFORE UPDATE OF expires_at ON uts.runtime_handles
FOR EACH ROW EXECUTE FUNCTION uts.guard_runtime_handle_expiry();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.guard_consumed_ticket(), uts.guard_runtime_handle_expiry() FROM PUBLIC;
--> statement-breakpoint

CREATE FUNCTION uts.feed_browser_session_end() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
  VALUES ('session', NEW.id::text, now() + interval '20 minutes')
  ON CONFLICT ON CONSTRAINT revocations_kind_subject_key DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.feed_browser_session_end() FROM PUBLIC;
--> statement-breakpoint

CREATE TRIGGER browser_session_end_feed AFTER UPDATE OF status ON uts.browser_sessions
FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.feed_browser_session_end();
