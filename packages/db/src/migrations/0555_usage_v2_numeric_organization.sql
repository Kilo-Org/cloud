-- Release any earlier migration's locks before waiting for the ledger. Acquire the
-- ADD COLUMN lock recursively (parent and leaves) with a short queue window. A failed
-- attempt releases all locks taken in its subtransaction before sleeping. Keep the
-- generated ALTER and Drizzle's journal write atomic: a failed deploy leaves neither.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
DO $$
DECLARE
  previous_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE "microdollar_usage_v2" IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', previous_timeout, true);
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE "microdollar_usage_v2" ADD COLUMN "organization_numeric_id" integer;
