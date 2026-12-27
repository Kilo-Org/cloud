SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Do not queue an ACCESS EXCLUSIVE lock behind active account traffic. Each failed attempt
-- rolls back to the exception block's savepoint before waiting, as in migration 0067.
DO $$
BEGIN
  FOR attempt IN 1..60 LOOP
    BEGIN
      LOCK TABLE uts.accounts IN ACCESS EXCLUSIVE MODE NOWAIT;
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
ALTER POLICY accounts_app_lock ON uts.accounts TO uts_app;
--> statement-breakpoint
ALTER POLICY accounts_app_erase ON uts.accounts TO uts_app;
--> statement-breakpoint
CREATE POLICY accounts_import_update ON uts.accounts FOR UPDATE TO uts_import
  USING (imported_at IS NOT NULL AND id !~ '^(uts_|bot-(ci|internal)-)')
  WITH CHECK (imported_at IS NOT NULL AND id !~ '^(uts_|bot-(ci|internal)-)');
--> statement-breakpoint
CREATE POLICY accounts_import_delete ON uts.accounts FOR DELETE TO uts_import
  USING (imported_at IS NOT NULL AND id !~ '^(uts_|bot-(ci|internal)-)');
