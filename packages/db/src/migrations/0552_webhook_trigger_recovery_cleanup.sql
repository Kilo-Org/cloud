CREATE TABLE "webhook_trigger_deletion_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text,
	"organization_id" uuid,
	"trigger_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "CHK_webhook_trigger_deletion_outbox_owner" CHECK ((
        ("webhook_trigger_deletion_outbox"."user_id" IS NOT NULL AND "webhook_trigger_deletion_outbox"."organization_id" IS NULL) OR
        ("webhook_trigger_deletion_outbox"."user_id" IS NULL AND "webhook_trigger_deletion_outbox"."organization_id" IS NOT NULL)
      ))
);
--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "execution_user_id" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "runs_as_creator" boolean;--> statement-breakpoint
CREATE INDEX "IDX_webhook_trigger_deletion_outbox_due" ON "webhook_trigger_deletion_outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "IDX_webhook_trigger_deletion_outbox_user" ON "webhook_trigger_deletion_outbox" USING btree ("user_id");