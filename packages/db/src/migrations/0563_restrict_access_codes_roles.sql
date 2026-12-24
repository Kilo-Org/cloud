DO $$
DECLARE
	restricted_role text;
BEGIN
	REVOKE ALL ON TABLE public.kiloclaw_access_codes FROM PUBLIC RESTRICT;

	FOREACH restricted_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader', 'kilocode_internal_read_proxy', 'session_sync_reader'] LOOP
		IF pg_catalog.to_regrole(restricted_role) IS NOT NULL THEN
			EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.kiloclaw_access_codes FROM %I RESTRICT', restricted_role);
		END IF;
	END LOOP;
END $$;
