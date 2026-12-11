-- Release the lock on the live usage table before dropping either retired table.
-- PostgreSQL truncated the foreign key name from migration 0188 to 63 bytes.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
DO $$
BEGIN
  FOR attempt IN 1..5 LOOP
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass('public.microdollar_usage_daily_repairs')
          AND conname = 'microdollar_usage_daily_repairs_usage_id_microdollar_usage_id_f'
      ) THEN
        ALTER TABLE IF EXISTS "microdollar_usage_daily_repairs"
          DROP CONSTRAINT IF EXISTS "microdollar_usage_daily_repairs_usage_id_microdollar_usage_id_f";
      END IF;
      EXIT;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      IF attempt = 5 THEN RAISE; END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
DROP TABLE IF EXISTS "microdollar_usage_daily_repairs";--> statement-breakpoint
DROP TABLE IF EXISTS "microdollar_usage_daily";--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
