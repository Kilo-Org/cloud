-- Keep the definer-privilege view readable only by the dedicated
-- session_sync_reader role. Supabase grants PUBLIC and API roles access to new
-- objects in public by default, which would otherwise expose every
-- organization's localSessionSync policy across tenants.
REVOKE ALL ON TABLE public.organization_local_session_sync_policy FROM PUBLIC RESTRICT;
--> statement-breakpoint
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'REVOKE ALL ON TABLE public.organization_local_session_sync_policy FROM %I RESTRICT',
        role_name
      );
    END IF;
  END LOOP;
END $$;
