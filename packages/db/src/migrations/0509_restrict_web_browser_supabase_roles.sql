DO $$
DECLARE
  browser_role text;
BEGIN
  REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM PUBLIC RESTRICT;
  FOREACH browser_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader'] LOOP
    IF pg_catalog.to_regrole(browser_role) IS NOT NULL THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM %I RESTRICT', browser_role);
    END IF;
  END LOOP;
END $$;
