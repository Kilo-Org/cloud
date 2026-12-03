SET LOCAL ROLE uts_owner;

GRANT UPDATE (sign_in_denied_audited_at) ON uts.accounts TO uts_app;
GRANT UPDATE (denied_audited_at) ON uts.browser_sessions, uts.refresh_grants, uts.third_party_grant_families TO uts_app;
GRANT INSERT (account_id, failures, window_started_at), UPDATE (failures, window_started_at)
  ON uts.account_user_code_failures TO uts_app;
GRANT INSERT (client_network, failures, window_started_at), UPDATE (failures, window_started_at)
  ON uts.network_user_code_failures, uts.network_email_code_failures TO uts_app;
GRANT SELECT ON uts.network_email_code_failures TO uts_app;
GRANT UPDATE (day_started_at, failures_in_day, status, stopped_until) ON uts.email_code_limits TO uts_app;
GRANT UPDATE (status, attempts) ON uts.email_codes TO uts_app;
GRANT INSERT (account_id, kind, details) ON uts.notices TO uts_app;

CREATE FUNCTION uts.guard_email_code_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.attempts < OLD.attempts
    OR (OLD.status = 'consumed' AND
      (NEW.status <> 'consumed' OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at))
    OR (OLD.status = 'exhausted' AND NEW.status = 'pending')
  THEN
    RAISE EXCEPTION 'email code cannot be reopened' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION uts.guard_email_code_progress() FROM PUBLIC;
CREATE TRIGGER email_codes_guard_progress BEFORE UPDATE ON uts.email_codes
  FOR EACH ROW EXECUTE FUNCTION uts.guard_email_code_progress();
