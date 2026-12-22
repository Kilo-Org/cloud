CREATE TABLE "cloud_agent_webhook_trigger_cleanups" (
	"id" uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"trigger_id" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "UQ_cloud_agent_webhook_trigger_cleanups_user_trigger" ON "cloud_agent_webhook_trigger_cleanups" USING btree ("user_id","trigger_id");--> statement-breakpoint
CREATE INDEX "IDX_cloud_agent_webhook_trigger_cleanups_next_attempt_at" ON "cloud_agent_webhook_trigger_cleanups" USING btree ("next_attempt_at");
