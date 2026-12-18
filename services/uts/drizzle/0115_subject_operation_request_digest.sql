SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Acquire ACCESS EXCLUSIVE on subject_operations with bounded NOWAIT retries so live authority
-- receipts never queue behind DDL. Plain `bytea` + NOT VALID check avoids PG 17's full-table
-- rewrite on `ADD COLUMN ... uts.sha256` (a constrained domain rewrites the heap even when
-- nullable); 0116 validates the 32-byte check under SHARE UPDATE EXCLUSIVE and grants access.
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
ALTER TABLE "uts"."subject_operations" ADD COLUMN "request_digest" bytea;--> statement-breakpoint
ALTER TABLE "uts"."subject_operations" ADD CONSTRAINT "subject_operations_request_digest_check" CHECK (((request_digest IS NULL) OR (octet_length(request_digest) = 32))) NOT VALID;
