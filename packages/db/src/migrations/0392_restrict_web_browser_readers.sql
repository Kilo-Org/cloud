DO $$
BEGIN
	REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM PUBLIC RESTRICT;

	IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'kilo_lease_replica_read') THEN
		REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM kilo_lease_replica_read RESTRICT;
	END IF;

	IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'uts_reader') THEN
		REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM uts_reader RESTRICT;
	END IF;
END $$;