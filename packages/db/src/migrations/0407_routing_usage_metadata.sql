CREATE TABLE "routing_model" (
	"routing_model_id" serial PRIMARY KEY NOT NULL,
	"routing_model" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "routing_table_version" (
	"routing_table_version_id" serial PRIMARY KEY NOT NULL,
	"routing_table_version" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "routing_variant" (
	"routing_variant_id" serial PRIMARY KEY NOT NULL,
	"routing_variant" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "fresh_pick_mode" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_mode_setting" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_mode_source" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_mode_override" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "fresh_pick_model_id" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "fresh_pick_variant_id" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_candidates" jsonb;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_candidate_count" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "task_type" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "subtask_type" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "context_complexity" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "reasoning_complexity" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "risk_level" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "execution_mode" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_outcome" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "classification_source" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "switch_reason" smallint;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "model_switched" boolean;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "requires_tools" boolean;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "picked_model_id" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "picked_variant_id" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "routing_table_version_id" integer;--> statement-breakpoint
ALTER TABLE "microdollar_usage_metadata" ADD COLUMN "parent_session_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_routing_model" ON "routing_model" USING btree ("routing_model");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_routing_table_version" ON "routing_table_version" USING btree ("routing_table_version");--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_routing_variant" ON "routing_variant" USING btree ("routing_variant");