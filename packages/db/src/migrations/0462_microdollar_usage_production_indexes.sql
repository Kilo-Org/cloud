COMMIT;--> statement-breakpoint
-- Free only invalid index names so the concurrent builds skip the valid production indexes.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '500ms', true);
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_kilo_user_id_abuse_agg1')
      AND indrelid = 'public.microdollar_usage'::regclass AND NOT indisvalid
  ) THEN
    ALTER INDEX public.idx_kilo_user_id_abuse_agg1
      RENAME TO migration_0462_invalid_kilo_user_id_abuse_agg1;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('public.idx_microdollar_usage_org_created_at')
      AND indrelid = 'public.microdollar_usage'::regclass AND NOT indisvalid
  ) THEN
    ALTER INDEX public.idx_microdollar_usage_org_created_at
      RENAME TO migration_0462_invalid_microdollar_usage_org_created_at;
  END IF;
END $$;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS migration_0462_invalid_kilo_user_id_abuse_agg1;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS migration_0462_invalid_microdollar_usage_org_created_at;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_kilo_user_id_abuse_agg1" ON "microdollar_usage" USING btree ("kilo_user_id") INCLUDE ("cost","abuse_classification","created_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_microdollar_usage_org_created_at" ON "microdollar_usage" USING btree ("organization_id","created_at") WHERE "microdollar_usage"."organization_id" is not null;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
