CREATE VIEW "public"."organization_local_session_sync_policy" AS (
  SELECT id AS organization_id,
         CASE
           WHEN jsonb_typeof(settings) <> 'object' THEN NULL
           WHEN NOT (settings ? 'localSessionSync') THEN 'allow'
           WHEN settings->>'localSessionSync' IN ('allow', 'deny') THEN settings->>'localSessionSync'
         END AS policy
  FROM public.organizations
  WHERE deleted_at IS NULL
);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'session_sync_reader') THEN
    GRANT SELECT ON public.organization_local_session_sync_policy TO session_sync_reader;
  END IF;
END $$;
