-- Isolate the generated ALTER as in 0455: release the parent and leaf locks before
-- later migrations. A retry after this transaction committed but before Drizzle
-- recorded it must skip the ALTER without queuing behind live ledger traffic.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.microdollar_usage_v2'::regclass
      AND attname = 'organization_numeric_id' AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;
  FOR attempt IN 1..10 LOOP
    BEGIN
      ALTER TABLE "microdollar_usage_v2" ADD COLUMN "organization_numeric_id" integer;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
