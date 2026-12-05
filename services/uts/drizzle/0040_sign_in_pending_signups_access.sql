SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The create card's pending row (0039) is written by the Worker's app role before anyone is
-- signed in. It may read and delete rows, insert only the columns below, and change only
-- consumed_at: the identity, the admission id, the binder hash and the return path are fixed at
-- insert, so a later request cannot repoint the card at another person or another destination.
GRANT SELECT, DELETE ON uts.sign_in_pending_signups TO uts_app;
--> statement-breakpoint
GRANT INSERT (id, admission_id, provider, subject, email, email_proven, method,
  turnstile_passed, client_id, hosted_domain, name, image_url, return_to, cookie_hash,
  created_at, expires_at, consumed_at),
  UPDATE (consumed_at) ON uts.sign_in_pending_signups TO uts_app;
--> statement-breakpoint

-- Keep the shared retention guard authoritative for the new table: an app delete is allowed only
-- an hour past the row's expiry, the same window sign_in_flows and the email rows use.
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
CREATE TRIGGER sign_in_pending_signups_guard_retention BEFORE DELETE ON uts.sign_in_pending_signups
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
