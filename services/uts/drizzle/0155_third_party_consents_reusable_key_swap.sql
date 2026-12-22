SET LOCAL ROLE uts_owner;
--> statement-breakpoint
-- Swap the active-consent key to the one 0154 built concurrently, which excludes review-bound
-- consents: a consent that approved only one RFC 9396 request must coexist with reusable consents
-- or another review-bound consent for the same tuple. Dropping the old index needs ACCESS
-- EXCLUSIVE on the table, taken with bounded NOWAIT retries so live consent reads and writes never
-- queue behind it; the drop and the rename are metadata-only.
DO $$
DECLARE
  attempt integer := 0;
BEGIN
  LOOP
    attempt := attempt + 1;
    BEGIN
      LOCK TABLE uts.third_party_consents IN ACCESS EXCLUSIVE MODE NOWAIT;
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
DROP INDEX uts.third_party_consents_active_key;
--> statement-breakpoint
ALTER INDEX uts.third_party_consents_active_reusable_key RENAME TO third_party_consents_active_key;
