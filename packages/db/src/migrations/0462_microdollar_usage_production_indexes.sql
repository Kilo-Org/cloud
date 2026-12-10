DO $$
DECLARE
  index_name text;
BEGIN
  SET LOCAL lock_timeout = '5s';
  FOREACH index_name IN ARRAY ARRAY['idx_kilo_user_id_abuse_agg1', 'idx_microdollar_usage_org_created_at'] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_namespace n ON n.oid = i.relnamespace
      WHERE n.nspname = 'public' AND i.relname = index_name AND NOT x.indisvalid
    ) THEN
      EXECUTE format('DROP INDEX public.%I', index_name);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
COMMIT;--> statement-breakpoint
SET statement_timeout = 0;--> statement-breakpoint
SET lock_timeout = 0;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_kilo_user_id_abuse_agg1" ON "microdollar_usage" USING btree ("kilo_user_id") INCLUDE ("cost","abuse_classification","created_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_microdollar_usage_org_created_at" ON "microdollar_usage" USING btree ("organization_id","created_at") WHERE "microdollar_usage"."organization_id" is not null;--> statement-breakpoint
RESET lock_timeout;--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
BEGIN;
