SET LOCAL ROLE uts_owner;
--> statement-breakpoint

GRANT UPDATE (sign_in_denied_audited_at) ON uts.accounts TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, failures, window_started_at), UPDATE (failures, window_started_at)
  ON uts.account_user_code_failures TO uts_app;
--> statement-breakpoint
GRANT INSERT (client_network, failures, window_started_at), UPDATE (failures, window_started_at)
  ON uts.network_user_code_failures, uts.network_email_code_failures TO uts_app;
--> statement-breakpoint
GRANT SELECT ON uts.network_email_code_failures TO uts_app;
--> statement-breakpoint
GRANT UPDATE (day_started_at, failures_in_day, status, stopped_until) ON uts.email_code_limits TO uts_app;
--> statement-breakpoint
GRANT UPDATE (status, attempts) ON uts.email_codes TO uts_app;
--> statement-breakpoint
GRANT DELETE ON uts.account_user_code_failures, uts.network_user_code_failures TO uts_app;
--> statement-breakpoint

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
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_email_code_progress() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER email_codes_guard_progress BEFORE UPDATE ON uts.email_codes
  FOR EACH ROW EXECUTE FUNCTION uts.guard_email_code_progress();
--> statement-breakpoint

CREATE FUNCTION uts.guard_user_code_failure_retention() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.window_started_at >= now() - interval '1 hour' THEN
    RAISE EXCEPTION 'a user-code failure window is still live' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_user_code_failure_retention() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER account_user_code_failures_guard_retention BEFORE DELETE ON uts.account_user_code_failures
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_user_code_failure_retention();
--> statement-breakpoint
CREATE TRIGGER network_user_code_failures_guard_retention BEFORE DELETE ON uts.network_user_code_failures
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
  EXECUTE FUNCTION uts.guard_user_code_failure_retention();
