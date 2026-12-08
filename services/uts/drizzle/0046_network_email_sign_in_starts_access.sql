SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The native email start's per-network window (0045). The Worker's app role may read and delete
-- rows, insert only its own columns, and raise the count or roll the window; nothing else is its.
GRANT SELECT, DELETE ON uts.network_email_sign_in_starts TO uts_app;
--> statement-breakpoint
GRANT INSERT (client_network, starts, window_started_at),
  UPDATE (starts, window_started_at) ON uts.network_email_sign_in_starts TO uts_app;
--> statement-breakpoint

-- The native email start's device-proof admission (0045): its own window, apart from the sends.
GRANT SELECT, DELETE ON uts.network_email_start_attestations TO uts_app;
--> statement-breakpoint
GRANT INSERT (client_network, attempts, window_started_at),
  UPDATE (attempts, window_started_at) ON uts.network_email_start_attestations TO uts_app;
--> statement-breakpoint

-- The project-wide daily Play Integrity budget of that start (0045): the app may raise the day's
-- count by one or begin a new day; nothing else is its.
GRANT SELECT, DELETE ON uts.email_start_play_decode_budget TO uts_app;
--> statement-breakpoint
GRANT INSERT (budget_day, decodes), UPDATE (decodes) ON uts.email_start_play_decode_budget TO uts_app;
--> statement-breakpoint

-- A start window cannot reset before its hour: the app may only raise the count of a live window,
-- or begin a new one with its first start. Row-local, like the wrong-code counters.
CREATE FUNCTION uts.guard_sign_in_start_window() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.window_started_at = now() AND NEW.starts = 1 THEN RETURN NEW; END IF;
  ELSIF OLD.window_started_at > now() - interval '1 hour' THEN
    IF NEW.window_started_at = OLD.window_started_at AND NEW.starts >= OLD.starts THEN RETURN NEW; END IF;
  ELSIF NEW.window_started_at = now() AND NEW.starts = 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a sign-in start window cannot reset before expiry'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_start_window';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_start_window() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER network_email_sign_in_starts_window BEFORE INSERT OR UPDATE ON uts.network_email_sign_in_starts
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_sign_in_start_window();
--> statement-breakpoint

-- The same row-local window for the device-proof admission: a live hour's attempt count only
-- rises, and a new window begins with its first attempt.
CREATE FUNCTION uts.guard_email_start_attestation_window() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.window_started_at = now() AND NEW.attempts = 1 THEN RETURN NEW; END IF;
  ELSIF OLD.window_started_at > now() - interval '1 hour' THEN
    IF NEW.window_started_at = OLD.window_started_at AND NEW.attempts >= OLD.attempts THEN RETURN NEW; END IF;
  ELSIF NEW.window_started_at = now() AND NEW.attempts = 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a device-proof window cannot reset before expiry'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_start_window';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_email_start_attestation_window() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER network_email_start_attestations_window BEFORE INSERT OR UPDATE ON uts.network_email_start_attestations
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_email_start_attestation_window();
--> statement-breakpoint

-- The daily decode budget only rises by one within its day, and a new day begins at one: the app
-- can neither reset the count nor jump it, so a flood cannot spend the code exchange's quota after
-- a reset.
CREATE FUNCTION uts.guard_email_start_play_budget() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.budget_day = (now() at time zone 'utc')::date AND NEW.decodes = 1 THEN RETURN NEW; END IF;
  ELSIF NEW.budget_day = OLD.budget_day AND NEW.decodes = OLD.decodes + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the daily decode budget only rises by one within its day'
    USING ERRCODE = '23514', CONSTRAINT = 'email_start_play_budget';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_email_start_play_budget() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER email_start_play_decode_budget_guard BEFORE INSERT OR UPDATE ON uts.email_start_play_decode_budget
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_email_start_play_budget();
--> statement-breakpoint

-- Retention: an app delete is allowed only an hour past the window's start, the same window the
-- wrong-code counters use.
CREATE OR REPLACE FUNCTION uts.guard_provider_sign_in_retention() RETURNS trigger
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
    WHEN 'network_email_sign_in_starts' THEN eligible := OLD.window_started_at <= now() - interval '1 hour';
    WHEN 'network_email_start_attestations' THEN eligible := OLD.window_started_at <= now() - interval '1 hour';
    WHEN 'email_start_play_decode_budget' THEN eligible := OLD.budget_day < (now() at time zone 'utc')::date - 7;
    WHEN 'sign_in_pending_signups' THEN eligible := OLD.expires_at < now() - interval '1 hour';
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
CREATE TRIGGER network_email_sign_in_starts_guard_retention BEFORE DELETE ON uts.network_email_sign_in_starts
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER network_email_start_attestations_guard_retention BEFORE DELETE ON uts.network_email_start_attestations
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint
CREATE TRIGGER email_start_play_decode_budget_guard_retention BEFORE DELETE ON uts.email_start_play_decode_budget
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
