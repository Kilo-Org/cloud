-- As in 0555, isolate the busy-table DDL and skip work already committed on retry.
DO $$
BEGIN
  IF to_regclass('public.microdollar_usage_v2_backfill') IS NOT NULL THEN RETURN; END IF;
CREATE TABLE "microdollar_usage_v2_backfill" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"cursor_at" timestamp with time zone DEFAULT '2025-03-01 00:00:00+00'::timestamptz NOT NULL,
	"cursor_id" uuid,
	"end_at" timestamp with time zone DEFAULT '2026-12-23 00:00:00+00'::timestamptz NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"scanned" bigint DEFAULT 0 NOT NULL,
	"inserted" bigint DEFAULT 0 NOT NULL,
	"last_started_at" timestamp with time zone,
	CONSTRAINT "usage_backfill_singleton" CHECK ("microdollar_usage_v2_backfill"."singleton"),
	CONSTRAINT "usage_backfill_range" CHECK ("microdollar_usage_v2_backfill"."cursor_at" >= '2025-03-01 00:00:00+00' AND "microdollar_usage_v2_backfill"."cursor_at" <= "microdollar_usage_v2_backfill"."end_at")
);
END $$;
--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = 'public.microdollar_usage_v2'::regclass
      AND attname = 'organization_id' AND NOT attisdropped
  ) THEN RETURN; END IF;
  -- Keep the attribution check and both drops atomic. Never attempt an unindexed
  -- ledger scan under the DDL lock if the expected partial index is missing.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public."IDX_microdollar_usage_v2_org_created_at"')
      AND indrelid = 'public.microdollar_usage_v2'::regclass AND indisvalid
  ) THEN
    RAISE EXCEPTION 'Missing valid v2 organization UUID index; check attribution before retiring organization_id';
  END IF;
  SET LOCAL enable_seqscan = off;
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE "microdollar_usage_v2" IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT FROM public.microdollar_usage_v2 WHERE organization_id IS NOT NULL AND organization_numeric_id IS NULL LIMIT 1) THEN
        RAISE EXCEPTION 'Resolve UUID-only microdollar_usage_v2 rows before retiring organization_id';
      END IF;
      DROP INDEX "IDX_microdollar_usage_v2_org_created_at";
      ALTER TABLE "microdollar_usage_v2" DROP COLUMN "organization_id";
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
