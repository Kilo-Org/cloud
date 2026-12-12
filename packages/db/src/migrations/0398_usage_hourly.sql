CREATE TABLE "usage_hourly" (
	"hour" timestamp with time zone NOT NULL,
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
) PARTITION BY RANGE ("hour");
--> statement-breakpoint
-- Hand-written: Drizzle cannot express partitions. Bounds carry an explicit +00
-- because a bare date is read in the session time zone. The usage-partition-maintenance
-- cron keeps the window ahead of the current month.
DO $$
DECLARE
  partition_start date;
  partition_end date;
BEGIN
  FOREACH partition_start IN ARRAY ARRAY['2026-11-01', '2026-12-01', '2027-01-01']::date[] LOOP
    partition_end := (partition_start + interval '1 month')::date;
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "usage_hourly" FOR VALUES FROM (%L) TO (%L)',
      'usage_hourly_' || to_char(partition_start, 'YYYY_MM'),
      partition_start::text || ' 00:00:00+00',
      partition_end::text || ' 00:00:00+00'
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "usage_hourly_hours" (
	"hour" timestamp with time zone PRIMARY KEY NOT NULL,
	"rows" integer NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_model" (
	"usage_model_id" serial PRIMARY KEY NOT NULL,
	"usage_model" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_project" (
	"usage_project_id" serial PRIMARY KEY NOT NULL,
	"usage_project" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_provider" (
	"usage_provider_id" serial PRIMARY KEY NOT NULL,
	"usage_provider" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_usage_hourly_hour" ON "usage_hourly" USING brin ("hour");--> statement-breakpoint
CREATE INDEX "IDX_usage_hourly_user_numeric_id_hour" ON "usage_hourly" USING btree ("user_numeric_id","hour");--> statement-breakpoint
CREATE INDEX "IDX_usage_hourly_organization_numeric_id_hour" ON "usage_hourly" USING btree ("organization_numeric_id","hour") WHERE "usage_hourly"."organization_numeric_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_usage_model" ON "usage_model" USING btree ("usage_model");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_usage_project" ON "usage_project" USING btree ("usage_project");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_usage_provider" ON "usage_provider" USING btree ("usage_provider");