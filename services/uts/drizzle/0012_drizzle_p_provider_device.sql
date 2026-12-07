SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT SELECT, DELETE ON uts.sign_in_flows TO uts_app;
--> statement-breakpoint
GRANT INSERT (state_hash, provider, binder_hash, intent, link_session_id, gate_pass_id, sso_connection_id, return_to, expires_at),
  UPDATE (status, consumed_at) ON uts.sign_in_flows TO uts_app;
--> statement-breakpoint
GRANT INSERT (device_code_hash, user_code_hash, client_id, scopes, expires_at, user_agent, client_ip, asn, country, city),
  UPDATE (status, account_id, gate_pass_id, approved_at, denied_at, auth_time, amr, consumed_at, grant_id, dpop_jkt,
    last_polled_at, poll_interval_seconds) ON uts.device_codes TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.device_codes, uts.email_codes, uts.email_code_limits, uts.network_email_code_failures TO uts_app;
--> statement-breakpoint

GRANT EXECUTE ON FUNCTION uts.anonymous_writer(inet) TO uts_app;
--> statement-breakpoint
-- The row fence is also used by the legacy function. Its narrow privileges cover the shared
-- organization lock, without granting the Worker general writes on the SSO connection.
ALTER FUNCTION uts.fence_workos_callback_during_organization_hold() SECURITY DEFINER;
--> statement-breakpoint

CREATE TRIGGER sign_in_flows_guard_consumed BEFORE UPDATE ON uts.sign_in_flows
  FOR EACH ROW EXECUTE FUNCTION uts.guard_consumed_proof();
--> statement-breakpoint

CREATE FUNCTION uts.guard_device_code_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (OLD.status = 'pending' AND NEW.status = 'consumed')
    OR (OLD.status = 'denied' AND (NEW.status, NEW.account_id, NEW.denied_at)
      IS DISTINCT FROM (OLD.status, OLD.account_id, OLD.denied_at))
    OR (OLD.status = 'consumed' AND (NEW.status, NEW.grant_id, NEW.dpop_jkt, NEW.consumed_at)
      IS DISTINCT FROM (OLD.status, OLD.grant_id, OLD.dpop_jkt, OLD.consumed_at))
    OR (OLD.status IN ('approved', 'consumed') AND (
      NEW.status = 'pending' OR NEW.account_id IS DISTINCT FROM OLD.account_id
      OR (NEW.status <> 'denied' AND (NEW.gate_pass_id, NEW.auth_time, NEW.amr, NEW.approved_at)
        IS DISTINCT FROM (OLD.gate_pass_id, OLD.auth_time, OLD.amr, OLD.approved_at))))
  THEN
    RAISE EXCEPTION 'a decided device code cannot be reopened or rebound' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_device_code_progress() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER device_codes_guard_progress BEFORE UPDATE ON uts.device_codes
  FOR EACH ROW EXECUTE FUNCTION uts.guard_device_code_progress();
--> statement-breakpoint

CREATE FUNCTION uts.guard_provider_sign_in_retention() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  eligible boolean;
BEGIN
  IF current_user = 'uts_owner' OR NOT pg_has_role(current_user, 'uts_app', 'USAGE') THEN
    RETURN OLD;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'sign_in_flows' THEN eligible := OLD.expires_at < now() - interval '1 hour';
    WHEN 'email_codes' THEN eligible := OLD.purpose = 'sign_in' AND OLD.expires_at < now() - interval '1 hour';
    WHEN 'email_code_limits' THEN eligible := OLD.purpose = 'sign_in'
      AND OLD.hour_started_at < now() - interval '1 hour'
      AND OLD.day_started_at < now() - interval '1 day'
      AND (OLD.status = 'open' OR OLD.stopped_until < now());
    WHEN 'network_email_code_failures' THEN eligible := OLD.window_started_at <= now() - interval '1 hour';
  END CASE;
  IF eligible IS NOT TRUE THEN
    RAISE EXCEPTION 'a sign-in row is still within retention' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_provider_sign_in_retention() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sign_in_flows_guard_retention BEFORE DELETE ON uts.sign_in_flows
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER email_codes_guard_retention BEFORE DELETE ON uts.email_codes
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER email_code_limits_guard_retention BEFORE DELETE ON uts.email_code_limits
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER network_email_code_failures_guard_retention BEFORE DELETE ON uts.network_email_code_failures
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER device_codes_guard_retention BEFORE DELETE ON uts.device_codes
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_expiring_sign_in_row();
