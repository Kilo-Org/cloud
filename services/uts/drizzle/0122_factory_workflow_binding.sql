SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.workflow_grants IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
ALTER TABLE "uts"."workflow_grants" ADD COLUMN "factory_binding" jsonb;
--> statement-breakpoint
GRANT INSERT (factory_binding) ON uts.workflow_grants TO uts_app;
