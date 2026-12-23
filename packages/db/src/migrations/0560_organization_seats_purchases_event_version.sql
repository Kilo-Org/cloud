-- Isolate the generated ALTER in its own retry-safe transaction so a retry
-- after this transaction committed but before Drizzle recorded it skips the
-- column without queuing behind live writes.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.organization_seats_purchases')
      AND attname = 'stripe_event_version'
      AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "organization_seats_purchases" ADD COLUMN "stripe_event_version" bigint;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(least(attempt, 5));
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
