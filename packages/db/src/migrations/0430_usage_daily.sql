CREATE TABLE "usage_daily" (
	"day" date NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"cache_hit_tokens" bigint NOT NULL,
	"cost_microdollars" bigint NOT NULL,
	"market_cost_microdollars" bigint NOT NULL,
	"latency_ms_sum" bigint NOT NULL,
	"generation_time_ms_sum" bigint NOT NULL,
	"user_numeric_id" integer,
	"organization_numeric_id" integer,
	"model_id" integer,
	"requested_model_id" integer,
	"auto_model_id" integer,
	"provider_id" integer,
	"inference_provider_id" integer,
	"feature_id" integer,
	"mode_id" integer,
	"project_id" integer,
	"request_count" integer NOT NULL,
	"error_count" integer NOT NULL,
	"cancelled_count" integer NOT NULL,
	"latency_count" integer NOT NULL,
	"generation_time_count" integer NOT NULL,
	"is_user_byok" boolean NOT NULL,
	"is_free" boolean NOT NULL
) PARTITION BY RANGE ("day");
--> statement-breakpoint
-- Hand-written: Drizzle cannot express partitions. Monthly partitions from 2025-04, where
-- `usage_hourly` starts, through 2027-02. The usage-partition-maintenance cron keeps the window
-- ahead of the current month. The table is new, so the DDL locks nothing that is in use.
DO $$
DECLARE
  partition_start date;
BEGIN
  FOR partition_start IN
    SELECT month::date FROM generate_series('2025-04-01'::timestamp, '2027-02-01'::timestamp, interval '1 month') AS month
  LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "usage_daily" FOR VALUES FROM (%L) TO (%L)',
      'usage_daily_' || to_char(partition_start, 'YYYY_MM'),
      partition_start::text,
      (partition_start + interval '1 month')::date::text
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "usage_daily_days" (
	"day" date PRIMARY KEY NOT NULL,
	"rows" integer NOT NULL,
	"hours_built_at" timestamp with time zone NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_usage_daily_day" ON "usage_daily" USING brin ("day");--> statement-breakpoint
CREATE INDEX "IDX_usage_daily_user_numeric_id_day" ON "usage_daily" USING btree ("user_numeric_id","day");--> statement-breakpoint
CREATE INDEX "IDX_usage_daily_organization_numeric_id_day" ON "usage_daily" USING btree ("organization_numeric_id","day") WHERE "usage_daily"."organization_numeric_id" IS NOT NULL;