CREATE OR REPLACE FUNCTION public.cli_sessions_v2_live_roster_fence() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  NEW."live_roster_fence" := pg_catalog.gen_random_uuid();
  RETURN NEW;
END;
$$;
