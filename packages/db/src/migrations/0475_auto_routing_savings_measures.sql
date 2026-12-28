ALTER TABLE "auto_routing_usage_hourly" ADD COLUMN "auto_answer_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "auto_routing_usage_hourly" ADD COLUMN "auto_answer_cost_microdollars" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "auto_routing_usage_hourly_hours" ADD COLUMN "build_version" integer DEFAULT 1 NOT NULL;