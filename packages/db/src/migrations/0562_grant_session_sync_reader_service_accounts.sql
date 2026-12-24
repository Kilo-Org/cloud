DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader') THEN
    GRANT SELECT (organization_id, kilo_user_id, status, deleted_at)
      ON public.organization_service_accounts
      TO session_sync_reader;
  END IF;
END $$;
