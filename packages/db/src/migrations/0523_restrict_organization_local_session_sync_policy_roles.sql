DO $$
DECLARE
	api_role text;
BEGIN
	REVOKE ALL ON TABLE public.organization_local_session_sync_policy FROM PUBLIC RESTRICT;

	FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
		IF pg_catalog.to_regrole(api_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.organization_local_session_sync_policy FROM %I RESTRICT', api_role);
		END IF;
	END LOOP;
END $$;
