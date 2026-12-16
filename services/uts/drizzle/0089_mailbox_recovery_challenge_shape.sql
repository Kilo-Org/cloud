SET LOCAL ROLE uts_owner;
--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.email_codes IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."email_codes" DROP CONSTRAINT "email_codes_account_shape";--> statement-breakpoint
ALTER TABLE "uts"."email_codes" DROP CONSTRAINT "email_codes_purpose_shape";--> statement-breakpoint
ALTER TABLE "uts"."email_codes" ADD CONSTRAINT "email_codes_mailbox_recovery_shape" CHECK (((purpose = 'mailbox_recovery'::uts.email_code_purpose) = (mailbox_recovery IS NOT NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."email_codes" ADD CONSTRAINT "email_codes_account_shape" CHECK (((purpose <> 'tier_a'::uts.email_code_purpose) OR (account_id IS NOT NULL))) NOT VALID;--> statement-breakpoint
ALTER TABLE "uts"."email_codes" ADD CONSTRAINT "email_codes_purpose_shape" CHECK (
CASE purpose
    WHEN 'tier_a'::uts.email_code_purpose THEN ((email IS NULL) AND (link_hash IS NULL) AND (return_to IS NULL) AND (binder_hash IS NULL) AND (code_hash IS NOT NULL))
    ELSE ((email IS NOT NULL) AND (link_hash IS NOT NULL) AND (return_to IS NOT NULL) AND (binder_hash IS NOT NULL))
END) NOT VALID;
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
    WHEN 'email_codes' THEN eligible := OLD.purpose IN ('sign_in', 'mailbox_recovery') AND OLD.expires_at < now() - interval '1 hour';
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