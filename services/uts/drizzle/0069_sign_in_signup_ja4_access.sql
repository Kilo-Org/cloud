SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Validate the NOT VALID check added by 0068 under SHARE UPDATE EXCLUSIVE so live sign-up reads
-- and writes keep running during the scan.
ALTER TABLE uts.sign_in_pending_signups VALIDATE CONSTRAINT sign_in_pending_signups_vercel_ja4;
--> statement-breakpoint
GRANT SELECT (tx_hash, ja4, binder_hash, created_at, expires_at),
  INSERT (tx_hash, ja4, expires_at),
  UPDATE (binder_hash, bound_at),
  DELETE ON uts.sign_in_signup_ja4 TO uts_app;
--> statement-breakpoint
GRANT INSERT (vercel_ja4) ON uts.sign_in_pending_signups TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_sign_in_signup_ja4_bind() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user = 'uts_owner' OR NOT pg_has_role(current_user, 'uts_app', 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF OLD.binder_hash IS NOT NULL OR NEW.binder_hash IS NULL
    OR OLD.expires_at <= now()
    OR OLD.created_at <= now() - interval '60 seconds'
    OR NEW.bound_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a live sign-up JA4 row binds only once within its bind window'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_signup_ja4_bind() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sign_in_signup_ja4_guard_bind
  BEFORE UPDATE ON uts.sign_in_signup_ja4
  FOR EACH ROW EXECUTE FUNCTION uts.guard_sign_in_signup_ja4_bind();
--> statement-breakpoint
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
    WHEN 'secret_crud_confirmations' THEN eligible := OLD.expires_at < now() - interval '1 hour';
    WHEN 'sign_in_signup_ja4' THEN eligible := OLD.expires_at <= now();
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
CREATE TRIGGER sign_in_signup_ja4_guard_retention
  BEFORE DELETE ON uts.sign_in_signup_ja4
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
