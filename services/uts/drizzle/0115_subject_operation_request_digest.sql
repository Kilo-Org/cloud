SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on subject_operations with bounded NOWAIT retries so live authority
-- receipts never queue behind DDL. A nullable plain bytea column is a metadata-only change.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.subject_operations IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt >= 60 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.05);
    END;
  END LOOP;
END
$$;
--> statement-breakpoint
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "uts"."subject_operations" ADD COLUMN "request_digest" bytea;
--> statement-breakpoint
GRANT SELECT (request_digest), INSERT (request_digest) ON uts.subject_operations TO uts_app;
