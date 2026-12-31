CREATE TABLE "manual_request_label_usage_hourly" (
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
	"task_type" smallint NOT NULL,
	"subtask_type" smallint
);
--> statement-breakpoint
CREATE TABLE "manual_request_label_usage_hourly_hours" (
	"hour" timestamp with time zone PRIMARY KEY NOT NULL,
	"rows" integer NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"general_usage_built_at" timestamp with time zone,
	"general_usage_matches" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_usage_hourly_hour" ON "manual_request_label_usage_hourly" USING brin ("hour");--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_usage_hourly_user_hour" ON "manual_request_label_usage_hourly" USING btree ("user_numeric_id","hour");--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_usage_hourly_org_hour" ON "manual_request_label_usage_hourly" USING btree ("organization_numeric_id","hour") WHERE "manual_request_label_usage_hourly"."organization_numeric_id" IS NOT NULL;