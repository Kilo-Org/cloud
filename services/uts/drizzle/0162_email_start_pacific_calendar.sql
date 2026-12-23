SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The day a native email start's Play decode budget may begin at `p_instant`: the Pacific day
-- Google's quota resets on. Retires the UTC fallback introduced during the 0072 cutover.
CREATE OR REPLACE FUNCTION uts.email_start_play_budget_day_valid(p_day date, p_instant timestamptz) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_day = (p_instant AT TIME ZONE 'America/Los_Angeles')::date
$$;
