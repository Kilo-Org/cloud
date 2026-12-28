CREATE TABLE "manual_request_label_attempts" (
	"usage_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"label_created_at" timestamp with time zone NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"request_claim" "bytea" NOT NULL,
	CONSTRAINT "manual_request_label_attempts_usage_id_created_at_pk" PRIMARY KEY("usage_id","created_at"),
	CONSTRAINT "manual_request_label_attempts_time_check" CHECK (substr("manual_request_label_attempts"."usage_id"::text, 15, 1) = '7'
    AND "manual_request_label_attempts"."created_at" = to_timestamp(('x' || replace(left("manual_request_label_attempts"."usage_id"::text, 13), '-', ''))::bit(48)::bigint / 1000.0)),
	CONSTRAINT "manual_request_label_attempts_claim_check" CHECK (octet_length("manual_request_label_attempts"."request_claim") = 32)
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
CREATE TABLE "manual_request_labels" (
	"request_claim" "bytea" NOT NULL,
	"user_numeric_id" integer NOT NULL,
	"session_numeric_id" bigint,
	"step_kind" smallint NOT NULL,
	"first_usage_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"task_type" smallint,
	"subtask_type" smallint,
	"context_complexity" smallint,
	"reasoning_complexity" smallint,
	"risk_level" smallint,
	"execution_mode" smallint,
	"requires_tools" boolean,
	"confidence" real,
	"requested_model_id" integer NOT NULL,
	"classifier_model_id" integer,
	"status" smallint NOT NULL,
	"labelled_at" timestamp with time zone,
	CONSTRAINT "manual_request_labels_request_claim_created_at_pk" PRIMARY KEY("request_claim","created_at"),
	CONSTRAINT "manual_request_labels_time_check" CHECK (substr("manual_request_labels"."first_usage_id"::text, 15, 1) = '7'
    AND "manual_request_labels"."created_at" = to_timestamp(('x' || replace(left("manual_request_labels"."first_usage_id"::text, 13), '-', ''))::bit(48)::bigint / 1000.0)),
	CONSTRAINT "manual_request_labels_claim_check" CHECK (octet_length("manual_request_labels"."request_claim") = 32),
	CONSTRAINT "manual_request_labels_step_kind_check" CHECK ("manual_request_labels"."step_kind" IN (1, 2)),
	CONSTRAINT "manual_request_labels_status_check" CHECK ("manual_request_labels"."status" IN (1, 2, 3)
        AND (("manual_request_labels"."status" = 2 AND "manual_request_labels"."labelled_at" IS NOT NULL AND "manual_request_labels"."task_type" IS NOT NULL)
          OR ("manual_request_labels"."status" <> 2 AND "manual_request_labels"."labelled_at" IS NULL AND "manual_request_labels"."task_type" IS NULL)))
) PARTITION BY RANGE ("created_at");
--> statement-breakpoint
-- Both created_at keys are UUIDv7 mint times, not insertion times. Drizzle cannot
-- declare partitions. Bootstrap the same UTC window that usage-partition-maintenance extends.
DO $$
DECLARE
  current_month date := date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date;
  month_start date;
  parent_name text;
BEGIN
  FOREACH parent_name IN ARRAY ARRAY['manual_request_labels', 'manual_request_label_attempts'] LOOP
    FOR month_start IN
      SELECT generate_series(current_month, current_month + interval '2 months', interval '1 month')::date
    LOOP
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        parent_name || '_' || to_char(month_start, 'YYYY_MM'),
        parent_name,
        month_start::text || ' 00:00:00+00',
        (month_start + interval '1 month')::date::text || ' 00:00:00+00'
      );
    END LOOP;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE INDEX "IDX_manual_request_label_attempts_user_numeric_id" ON "manual_request_label_attempts" USING btree ("user_numeric_id");--> statement-breakpoint
CREATE INDEX "IDX_manual_request_labels_user_numeric_id" ON "manual_request_labels" USING btree ("user_numeric_id");