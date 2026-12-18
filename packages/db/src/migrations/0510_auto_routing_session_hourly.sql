CREATE TABLE "auto_routing_session_hourly" (
	"hour" timestamp with time zone NOT NULL,
	"user_numeric_id" integer,
	"organization_numeric_id" integer,
	"session_key" bigint,
	"routing_type" smallint NOT NULL,
	"request_count" integer NOT NULL,
	CONSTRAINT "UQ_auto_routing_session_hourly" UNIQUE NULLS NOT DISTINCT("hour","organization_numeric_id","user_numeric_id","session_key","routing_type"),
	CONSTRAINT "auto_routing_session_hourly_routing_type_check" CHECK ("auto_routing_session_hourly"."routing_type" IN (1, 2, 3))
) PARTITION BY RANGE ("hour");
--> statement-breakpoint
-- Hand-written: Drizzle cannot express partitions. Creates the current UTC month and the next
-- two, the window the usage-partition-maintenance cron keeps ahead. Bounds carry an explicit +00
-- because a bare date is read in the session time zone. The table is new, so the DDL locks
-- nothing that is in use.
DO $$
DECLARE
  partition_start date;
BEGIN
  FOR partition_start IN
    SELECT month::date FROM generate_series(
      date_trunc('month', now() AT TIME ZONE 'UTC'),
      date_trunc('month', now() AT TIME ZONE 'UTC') + interval '2 months',
      interval '1 month'
    ) AS month
  LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "auto_routing_session_hourly" FOR VALUES FROM (%L) TO (%L)',
      'auto_routing_session_hourly_' || to_char(partition_start, 'YYYY_MM'),
      partition_start::text || ' 00:00:00+00',
      (partition_start + interval '1 month')::date::text || ' 00:00:00+00'
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE TABLE "auto_routing_session_hourly_hours" (
	"hour" timestamp with time zone PRIMARY KEY NOT NULL,
	"rows" integer NOT NULL,
	"built_at" timestamp with time zone DEFAULT now() NOT NULL,
	"general_usage_built_at" timestamp with time zone,
	"general_usage_matches" boolean DEFAULT false NOT NULL,
	"build_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "IDX_auto_routing_session_hourly_hour" ON "auto_routing_session_hourly" USING brin ("hour");--> statement-breakpoint
CREATE INDEX "IDX_auto_routing_session_hourly_user_hour" ON "auto_routing_session_hourly" USING btree ("user_numeric_id","hour");--> statement-breakpoint
CREATE INDEX "IDX_auto_routing_session_hourly_org_hour" ON "auto_routing_session_hourly" USING btree ("organization_numeric_id","hour") WHERE "auto_routing_session_hourly"."organization_numeric_id" IS NOT NULL;