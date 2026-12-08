SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The secret-CRUD approval confirmations (0048): the app role may read them, create a pending
-- row in its own columns, move status forward once per transition under the guard below, and
-- delete only past retention. Nothing else is its.
GRANT SELECT, DELETE ON uts.secret_crud_confirmations TO uts_app;
--> statement-breakpoint
GRANT INSERT (account_id, browser_session_id, action, request_id, nonce, target, challenge_hash, expires_at),
  UPDATE (status, confirmation_code_hash, consumed_at) ON uts.secret_crud_confirmations TO uts_app;
--> statement-breakpoint

-- One decision, once: pending -> confirmed (code hash set) -> redeemed (consumed set, code
-- hash unchanged). No other app update is legal, so a redeemed confirmation can never be
-- un-consumed or re-pointed at another code.
CREATE FUNCTION uts.guard_secret_crud_confirmation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'pending' AND NEW.confirmation_code_hash IS NULL AND NEW.consumed_at IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF OLD.status = 'pending' AND NEW.status = 'confirmed'
    AND OLD.confirmation_code_hash IS NULL AND NEW.confirmation_code_hash IS NOT NULL
    AND NEW.consumed_at IS NULL THEN
    RETURN NEW;
  ELSIF OLD.status = 'confirmed' AND NEW.status = 'redeemed'
    AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL
    AND NEW.confirmation_code_hash = OLD.confirmation_code_hash THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a secret-crud confirmation moves pending -> confirmed -> redeemed, once each'
    USING ERRCODE = '23514', CONSTRAINT = 'secret_crud_confirmations_transition';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_secret_crud_confirmation() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER secret_crud_confirmations_guard BEFORE INSERT OR UPDATE ON uts.secret_crud_confirmations
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_secret_crud_confirmation();
--> statement-breakpoint

-- Retention: an app delete is allowed only an hour past expiry, like the other sign-in rows.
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
CREATE TRIGGER secret_crud_confirmations_guard_retention BEFORE DELETE ON uts.secret_crud_confirmations
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
