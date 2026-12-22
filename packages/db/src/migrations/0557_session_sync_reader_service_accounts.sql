-- The session-sync reader evaluates the shared organization membership
-- predicate, which excludes suspended and soft-deleted service accounts. Grant
-- only the service-account columns that predicate reads.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader') THEN
    GRANT SELECT (kilo_user_id, status, deleted_at)
      ON public.organization_service_accounts
      TO session_sync_reader;
  END IF;
END $$;
