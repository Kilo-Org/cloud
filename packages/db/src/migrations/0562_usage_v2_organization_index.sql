-- As in 0555, isolate the busy-table DDL and skip work already committed on retry.
-- Production partitions already have this index, so CREATE INDEX only attaches it. It holds
-- SHARE locks on the parent and every partition, which block all ledger writes until commit.
COMMIT;--> statement-breakpoint
BEGIN;--> statement-breakpoint
SET LOCAL lock_timeout = '250ms';--> statement-breakpoint
SET LOCAL statement_timeout = '6min';--> statement-breakpoint
DO $$
DECLARE
  maintenance_deadline timestamptz := clock_timestamp() + interval '5 minutes';
  leaf regclass;
  has_rows boolean;
BEGIN
  IF EXISTS (
    SELECT FROM pg_index
    WHERE indexrelid = to_regclass('public."IDX_microdollar_usage_v2_org_numeric_created_at"')
      AND indrelid = 'public.microdollar_usage_v2'::regclass AND indisvalid
  ) THEN RETURN; END IF;
  FOR attempt IN 1..10 LOOP
    -- VACUUM and ANALYZE conflict with SHARE too, and outlast the lock timeout. Wait for
    -- them without a lock request, because a queued request stalls ledger writes.
    WHILE EXISTS (
      SELECT FROM pg_locks
      WHERE locktype = 'relation' AND mode = 'ShareUpdateExclusiveLock' AND granted
        AND pid <> pg_backend_pid()
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND (relation = 'public.microdollar_usage_v2'::regclass OR relation IN (
          SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.microdollar_usage_v2'::regclass
        ))
    ) LOOP
      IF clock_timestamp() > maintenance_deadline THEN
        RAISE EXCEPTION 'Maintenance still holds a lock on microdollar_usage_v2; retry after it ends';
      END IF;
      PERFORM pg_sleep(0.5);
    END LOOP;
    BEGIN
      LOCK TABLE "microdollar_usage_v2" IN SHARE MODE;
      -- Never build an index on existing rows under this lock.
      FOR leaf IN
        SELECT inhrelid::regclass FROM pg_inherits
        WHERE inhparent = 'public.microdollar_usage_v2'::regclass AND NOT EXISTS (
          SELECT FROM pg_index JOIN pg_class ON pg_class.oid = indexrelid
          WHERE indrelid = inhrelid AND indisvalid AND NOT indisunique AND NOT indisexclusion AND NOT relispartition
            AND strpos(pg_get_indexdef(indexrelid), ' USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)') > 0
        )
      LOOP
        EXECUTE format('SELECT EXISTS (SELECT FROM %s)', leaf) INTO has_rows;
        IF has_rows THEN
          RAISE EXCEPTION 'Partition % has rows but no valid organization index', leaf
            USING HINT = format('Run: CREATE INDEX CONCURRENTLY ON %s (organization_numeric_id, created_at) WHERE organization_numeric_id IS NOT NULL', leaf);
        END IF;
      END LOOP;
      CREATE INDEX "IDX_microdollar_usage_v2_org_numeric_created_at" ON "microdollar_usage_v2" USING btree ("organization_numeric_id","created_at") WHERE "microdollar_usage_v2"."organization_numeric_id" is not null;
      -- PostgreSQL also attaches a matching INVALID index, which leaves the parent invalid.
      IF NOT (
        SELECT indisvalid FROM pg_index
        WHERE indexrelid = 'public."IDX_microdollar_usage_v2_org_numeric_created_at"'::regclass
      ) THEN
        RAISE EXCEPTION 'A microdollar_usage_v2 partition has an invalid organization index'
          USING HINT = 'Drop the invalid index with DROP INDEX CONCURRENTLY, then retry';
      END IF;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
BEGIN;
