SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The Play decode budget of one account or of the whole code exchange (B3-29). The app may read
-- it, start a key's Pacific day at one decode, raise that day's count by one, and delete a day a
-- week past; nothing else is its.
GRANT SELECT, DELETE ON uts.play_decode_budget TO uts_app;
--> statement-breakpoint
GRANT INSERT (scope, key, day, decodes), UPDATE (decodes) ON uts.play_decode_budget TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_play_decode_budget() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.day = (now() AT TIME ZONE 'America/Los_Angeles')::date AND NEW.decodes = 1 THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.scope = OLD.scope AND NEW.key = OLD.key AND NEW.day = OLD.day
    AND NEW.decodes = OLD.decodes + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a Play decode budget starts at one on its Pacific day and only rises by one'
    USING ERRCODE = '23514', CONSTRAINT = 'play_decode_budget';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_play_decode_budget() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER play_decode_budget_guard BEFORE INSERT OR UPDATE ON uts.play_decode_budget
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_play_decode_budget();
--> statement-breakpoint

-- Sidebar grant tombstones (B4-39): the app may record one and test that its id exists. It never
-- reads a stored binding back, and a tombstone is never rewritten or removed. Both sides of the
-- tombstone pair take the same advisory lock so a live grant and a disagreeing tombstone can never
-- race, and a pre-retired sidebar grant id can never be registered (mirroring 0024's worktree pair).
GRANT SELECT (id), INSERT (id, parent_binding) ON uts.workspace_sidebar_grant_revocations TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.check_sidebar_retirement_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sidebar grant retirement requires read committed isolation'
      USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:' || NEW.id::text, 0));
  IF EXISTS (
    SELECT 1 FROM uts.workspace_sidebar_grants
    WHERE id = NEW.id AND parent_binding IS DISTINCT FROM NEW.parent_binding
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sidebar_retirement_binding() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER sidebar_retirement_binding
  BEFORE INSERT ON uts.workspace_sidebar_grant_revocations
  FOR EACH ROW EXECUTE FUNCTION uts.check_sidebar_retirement_binding();
--> statement-breakpoint
CREATE FUNCTION uts.check_sidebar_issue_not_retired() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'sidebar grant creation requires read committed isolation'
      USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:' || NEW.id::text, 0));
  IF EXISTS (SELECT 1 FROM uts.workspace_sidebar_grant_revocations WHERE id = NEW.id) THEN
    RAISE EXCEPTION 'sidebar grant is already retired' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.check_sidebar_issue_not_retired() FROM PUBLIC;
--> statement-breakpoint

-- The rolling 24-hour device-proof window of one client network (B3-30). Drizzle names every
-- column of `.insert(network)`, so the app needs INSERT on the daily pair even while it writes the
-- defaults.
GRANT INSERT (day_started_at, day_attempts), UPDATE (day_started_at, day_attempts)
  ON uts.network_email_start_attestations TO uts_app;
--> statement-breakpoint

-- The hourly window keeps its rules. The daily pair is either left as it is (a Worker that predates
-- it), raised by one within its live day, or started at now() with one attempt once no day is live.
CREATE OR REPLACE FUNCTION uts.guard_email_start_attestation_window() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  hourly boolean;
  daily boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    hourly := NEW.window_started_at = now() AND NEW.attempts = 1;
    daily := (NEW.day_started_at IS NULL AND NEW.day_attempts = 0)
      OR (NEW.day_started_at = now() AND NEW.day_attempts = 1);
  ELSE
    IF OLD.window_started_at > now() - interval '1 hour' THEN
      hourly := NEW.window_started_at = OLD.window_started_at AND NEW.attempts >= OLD.attempts;
    ELSE
      hourly := NEW.window_started_at = now() AND NEW.attempts = 1;
    END IF;
    daily := (NEW.day_started_at IS NOT DISTINCT FROM OLD.day_started_at
        AND NEW.day_attempts = OLD.day_attempts)
      OR (OLD.day_started_at > now() - interval '24 hours'
        AND NEW.day_started_at = OLD.day_started_at AND NEW.day_attempts = OLD.day_attempts + 1)
      OR ((OLD.day_started_at IS NULL OR OLD.day_started_at <= now() - interval '24 hours')
        AND NEW.day_started_at = now() AND NEW.day_attempts = 1);
  END IF;
  IF hourly IS TRUE AND daily IS TRUE THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a device-proof window cannot reset before expiry'
    USING ERRCODE = '23514', CONSTRAINT = 'sign_in_start_window';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_email_start_attestation_window() FROM PUBLIC;
--> statement-breakpoint

-- Retention, as in 0069, with two changes: a Play decode budget day may go a week after its
-- Pacific day, and a device-proof row whose hour ended while its day is live is skipped, not
-- refused, because a maintenance Worker that predates the daily window selects rows by their hour
-- alone and must not fail its whole batch.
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
    WHEN 'network_email_start_attestations' THEN
      eligible := OLD.window_started_at <= now() - interval '1 hour';
      IF eligible AND OLD.day_started_at IS NOT NULL
        AND OLD.day_started_at + interval '24 hours' > now() THEN
        RETURN NULL;
      END IF;
    WHEN 'email_start_play_decode_budget' THEN eligible := OLD.budget_day < (now() at time zone 'utc')::date - 7;
    WHEN 'play_decode_budget' THEN eligible := OLD.day < (now() at time zone 'America/Los_Angeles')::date - 7;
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
CREATE TRIGGER play_decode_budget_guard_retention BEFORE DELETE ON uts.play_decode_budget
  FOR EACH ROW EXECUTE FUNCTION uts.guard_provider_sign_in_retention();
--> statement-breakpoint

-- Stored SSO proof of a new third-party grant family or workflow grant (B3-32, B4-36): written once
-- at creation, never updated by the app.
GRANT INSERT (sso_organization_id) ON uts.third_party_grant_families TO uts_app;
--> statement-breakpoint
GRANT INSERT (sso_connection_id, sso_organization_id) ON uts.workflow_grants TO uts_app;
--> statement-breakpoint

-- The step-up purpose a browser handle's ceremony proved (B3-33). Nothing trusts it on its own.
GRANT UPDATE (handle_step_up_purpose) ON uts.browser_sessions TO uts_app;
--> statement-breakpoint

-- One-shot sign-up JA4 rows (B3-34): the app may read and stamp the consumption.
GRANT SELECT (consumed_at), UPDATE (consumed_at) ON uts.sign_in_signup_ja4 TO uts_app;
--> statement-breakpoint

-- Two disjoint app transitions: bind a live row within its bind window, or consume a bound live row
-- at now() without touching its binding. Neither may combine with the other, and a consumed row is
-- never rewritten or reopened.
CREATE OR REPLACE FUNCTION uts.guard_sign_in_signup_ja4_bind() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user = 'uts_owner' OR NOT pg_has_role(current_user, 'uts_app', 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF OLD.binder_hash IS NULL AND NEW.binder_hash IS NOT NULL
    AND OLD.expires_at > now()
    AND OLD.created_at > now() - interval '60 seconds'
    AND NEW.bound_at = now()
    AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.binder_hash IS NOT NULL AND OLD.consumed_at IS NULL
    AND OLD.expires_at > now()
    AND NEW.binder_hash = OLD.binder_hash AND NEW.bound_at = OLD.bound_at
    AND NEW.consumed_at = now() THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'a live sign-up JA4 row binds only once within its bind window and is consumed only once after it'
    USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_signup_ja4_bind() FROM PUBLIC;
--> statement-breakpoint

-- Exchange attempts of a provider sign-in flow (B3-31): an actual change is exactly one more, up to
-- two, on a live flow that stays issued. Status-only and proof-only updates keep their own guards.
GRANT UPDATE (exchange_attempts) ON uts.sign_in_flows TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.guard_sign_in_flow_exchange_attempts() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.exchange_attempts IS DISTINCT FROM OLD.exchange_attempts + 1
    OR NEW.exchange_attempts > 2
    OR OLD.status <> 'issued' OR NEW.status <> 'issued'
    OR OLD.expires_at <= now()
  THEN
    RAISE EXCEPTION 'a live issued sign-in flow counts at most two exchange attempts, one at a time'
      USING ERRCODE = '23514', CONSTRAINT = 'sign_in_flow_exchange_attempts';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_sign_in_flow_exchange_attempts() FROM PUBLIC;
--> statement-breakpoint
-- Acquire the CREATE TRIGGER locks on the live tables with `NOWAIT` inside a savepointed retry
-- loop, as in `0066_revocation_stamp_and_operator_audit.sql`, so the migration never queues ahead
-- of writers that run with a 1-second `lock_timeout`. It is the last step, so the locks are held
-- only through the ledger commit.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.sign_in_flows, uts.workspace_sidebar_grants IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sign_in_flow_exchange_attempts BEFORE UPDATE OF exchange_attempts ON uts.sign_in_flows
  FOR EACH ROW WHEN (OLD.exchange_attempts IS DISTINCT FROM NEW.exchange_attempts AND current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_sign_in_flow_exchange_attempts();
--> statement-breakpoint
CREATE TRIGGER sidebar_issue_not_retired BEFORE INSERT ON uts.workspace_sidebar_grants
  FOR EACH ROW EXECUTE FUNCTION uts.check_sidebar_issue_not_retired();
