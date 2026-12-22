CREATE TABLE "microdollar_usage_v2_backfill" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"cursor_at" timestamp with time zone DEFAULT '2025-03-01 00:00:00+00'::timestamptz NOT NULL,
	"cursor_id" uuid,
	"end_at" timestamp with time zone NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"scanned" bigint DEFAULT 0 NOT NULL,
	"inserted" bigint DEFAULT 0 NOT NULL,
	"last_started_at" timestamp with time zone,
	CONSTRAINT "usage_backfill_singleton" CHECK ("microdollar_usage_v2_backfill"."singleton"),
	CONSTRAINT "usage_backfill_range" CHECK ("microdollar_usage_v2_backfill"."cursor_at" >= '2025-03-01 00:00:00+00' AND "microdollar_usage_v2_backfill"."cursor_at" <= "microdollar_usage_v2_backfill"."end_at")
);
