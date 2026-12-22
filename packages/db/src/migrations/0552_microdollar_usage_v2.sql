CREATE TABLE "microdollar_usage_v2" (
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cost" bigint NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cache_write_tokens" bigint NOT NULL,
	"cache_hit_tokens" bigint NOT NULL,
	"market_cost" bigint,
	"non_inference_cost" bigint,
	"session_numeric_id" bigint,
	"parent_session_numeric_id" bigint,
	"machine_numeric_id" bigint,
	"id" uuid NOT NULL,
	"organization_id" uuid,
	"user_numeric_id" integer,
	"provider_id" integer,
	"model_id" integer,
	"requested_model_id" integer,
	"inference_provider_id" integer,
	"project_id" integer,
	"http_user_agent_id" integer,
	"http_ip_id" integer,
	"vercel_ip_city_id" integer,
	"vercel_ip_country_id" integer,
	"ja4_digest_id" integer,
	"finish_reason_id" integer,
	"latency" real,
	"generation_time" real,
	"editor_name_id" integer,
	"api_kind_id" integer,
	"feature_id" integer,
	"mode_id" integer,
	"auto_model_id" integer,
	"reasoning_setting_id" integer,
	"inference_region_id" integer,
	"system_prompt_kind_id" integer,
	"fresh_pick_model_id" integer,
	"fresh_pick_variant_id" integer,
	"picked_model_id" integer,
	"picked_variant_id" integer,
	"routing_table_version_id" integer,
	"status_code" smallint,
	"fresh_pick_mode" smallint,
	"routing_mode_setting" smallint,
	"routing_mode_source" smallint,
	"routing_mode_override" smallint,
	"task_type" smallint,
	"subtask_type" smallint,
	"context_complexity" smallint,
	"reasoning_complexity" smallint,
	"risk_level" smallint,
	"execution_mode" smallint,
	"routing_outcome" smallint,
	"classification_source" smallint,
	"switch_reason" smallint,
	"has_error" boolean DEFAULT false NOT NULL,
	"is_byok" boolean,
	"is_user_byok" boolean,
	"streamed" boolean,
	"cancelled" boolean,
	"has_tools" boolean,
	"is_free" boolean,
	"model_switched" boolean,
	"requires_tools" boolean,
	"client_request_id" text,
	CONSTRAINT "microdollar_usage_v2_id_created_at_pk" PRIMARY KEY("id","created_at")
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
-- Drizzle cannot declare partitions. Cover the entire ledger (since 2025) without reading
-- or copying it. A lower catch-all accepts older synthetic fixtures without a DEFAULT
-- partition that would need to be locked and scanned when attaching a new month.
DO $$
DECLARE
  month_start date := '2025-01-01';
  last_month date := date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 months';
  lower_bound text := 'MINVALUE';
  suffix text := 'before_2025';
BEGIN
  WHILE month_start <= last_month + interval '1 month' LOOP
    EXECUTE format(
      'CREATE TABLE %I PARTITION OF microdollar_usage_v2 FOR VALUES FROM (%s) TO (%L)
       WITH (autovacuum_vacuum_insert_scale_factor = 0, autovacuum_vacuum_insert_threshold = 500000,
             autovacuum_freeze_min_age = 0, autovacuum_vacuum_cost_delay = 20,
             autovacuum_analyze_scale_factor = 0.01)',
      'microdollar_usage_v2_' || suffix, lower_bound, month_start::text || ' 00:00:00+00'
    );
    lower_bound := quote_literal(month_start::text || ' 00:00:00+00');
    suffix := to_char(month_start, 'YYYY_MM');
    month_start := month_start + interval '1 month';
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "usage_machine" (
	"machine_numeric_id" bigserial PRIMARY KEY NOT NULL,
	"machine_id" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_microdollar_usage_v2_created_at" ON "microdollar_usage_v2" USING brin ("created_at");--> statement-breakpoint
CREATE INDEX "IDX_microdollar_usage_v2_user_created_at" ON "microdollar_usage_v2" USING btree ("user_numeric_id","created_at") WHERE "microdollar_usage_v2"."user_numeric_id" is not null;--> statement-breakpoint
CREATE INDEX "IDX_microdollar_usage_v2_org_created_at" ON "microdollar_usage_v2" USING btree ("organization_id","created_at") WHERE "microdollar_usage_v2"."organization_id" is not null;--> statement-breakpoint
CREATE INDEX "IDX_microdollar_usage_v2_session" ON "microdollar_usage_v2" USING btree ("session_numeric_id") WHERE "microdollar_usage_v2"."session_numeric_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_usage_machine" ON "usage_machine" USING btree ("machine_id");
