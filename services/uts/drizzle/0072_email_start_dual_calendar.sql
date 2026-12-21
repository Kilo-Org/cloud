SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The day a native email start's Play decode budget may begin at `p_instant`: the UTC day the
-- current Worker writes, or the Pacific day Google's quota resets on, so writers on either side of
-- the cutover both start their own day. Pure, so a test can probe fixed boundary instants.
CREATE FUNCTION uts.email_start_play_budget_day_valid(p_day date, p_instant timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_day = (p_instant AT TIME ZONE 'UTC')::date
    OR p_day = (p_instant AT TIME ZONE 'America/Los_Angeles')::date
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.email_start_play_budget_day_valid(date, timestamptz) FROM PUBLIC;
--> statement-breakpoint
-- The budget trigger runs with the app's rights, so the app calls the predicate through it.
GRANT EXECUTE ON FUNCTION uts.email_start_play_budget_day_valid(date, timestamptz) TO uts_app;
--> statement-breakpoint

-- As in 0047, except that a new day may begin on either calendar's current date. A day still only
-- rises by one, and retention still counts UTC days.
CREATE OR REPLACE FUNCTION uts.guard_email_start_play_budget() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF uts.email_start_play_budget_day_valid(NEW.budget_day, now()) AND NEW.decodes = 1 THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.budget_day = OLD.budget_day AND NEW.decodes = OLD.decodes + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'the daily decode budget only rises by one within its day'
    USING ERRCODE = '23514', CONSTRAINT = 'email_start_play_budget';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.guard_email_start_play_budget() FROM PUBLIC;
