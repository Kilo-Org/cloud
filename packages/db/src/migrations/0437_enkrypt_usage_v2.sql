CREATE TABLE "enkrypt_usage_v2" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"charged_microdollars" bigint NOT NULL,
	"session_numeric_id" bigint NOT NULL,
	"id" uuid NOT NULL,
	"microdollar_usage_id" uuid NOT NULL,
	"organization_numeric_id" integer NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"requested_model_id" integer NOT NULL,
	"project_id" integer NOT NULL,
	"enkrypt_credits_cost" real NOT NULL,
	"latency_ms" integer NOT NULL,
	"scanned_characters" integer NOT NULL,
	"decision_id" smallint NOT NULL,
	"guardrail_id" smallint NOT NULL,
	"fired_detector_ids" smallint[] NOT NULL,
	CONSTRAINT "enkrypt_usage_v2_id_created_at_pk" PRIMARY KEY("id","created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
-- Hand-written: Drizzle cannot express partitions. One partition for every month that the legacy
-- `enkrypt_usage` table has a partition for, so the `enkrypt-usage-v2-migration` cron can move its
-- rows, through two months after the current one. Bounds carry an explicit +00 because a bare date
-- is read in the session time zone. The usage-partition-maintenance cron keeps the window ahead of
-- the current month.
DO $$
DECLARE
  current_month date := date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date;
  first_month date;
  partition_start date;
  partition_end date;
BEGIN
  SELECT least(min(to_date(substr(c.relname, length('enkrypt_usage_') + 1), 'YYYY_MM')), current_month)
  INTO first_month
  FROM pg_inherits i
  JOIN pg_class c ON c.oid = i.inhrelid
  WHERE i.inhparent = 'public.enkrypt_usage'::regclass
    AND c.relname ~ '^enkrypt_usage_\d{4}_\d{2}$';
  first_month := coalesce(first_month, current_month);
  FOR partition_start IN
    SELECT generate_series(first_month, current_month + interval '2 months', interval '1 month')::date
  LOOP
    partition_end := (partition_start + interval '1 month')::date;
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "enkrypt_usage_v2" FOR VALUES FROM (%L) TO (%L)',
      'enkrypt_usage_v2_' || to_char(partition_start, 'YYYY_MM'),
      partition_start::text || ' 00:00:00+00',
      partition_end::text || ' 00:00:00+00'
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "usage_session" (
	"session_numeric_id" bigserial PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_enkrypt_usage_v2_organization_created_at" ON "enkrypt_usage_v2" USING btree ("organization_numeric_id","created_at");--> statement-breakpoint
CREATE INDEX "IDX_enkrypt_usage_v2_user_created_at" ON "enkrypt_usage_v2" USING btree ("user_numeric_id","created_at");--> statement-breakpoint
CREATE INDEX "IDX_enkrypt_usage_v2_microdollar_usage_id" ON "enkrypt_usage_v2" USING btree ("microdollar_usage_id");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_usage_session" ON "usage_session" USING btree ("session_id");