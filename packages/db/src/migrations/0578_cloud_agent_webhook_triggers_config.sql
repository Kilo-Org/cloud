ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "execution_user_id" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "uts_work_grant_id" uuid;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "variant" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "sandbox_allocation" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "environment_id" uuid;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "prompt_template" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "body_schema" jsonb;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "auto_commit" boolean;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "condense_on_complete" boolean;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "skip_if_running" boolean;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "webhook_auth_header" text;--> statement-breakpoint
ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "webhook_auth_secret_hash" text;
