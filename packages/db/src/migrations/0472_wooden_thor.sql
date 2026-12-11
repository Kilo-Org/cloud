ALTER TABLE "cloud_agent_user_settings" ADD COLUMN "auto_commit" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_agent_user_settings" ADD COLUMN "auto_push" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "cloud_agent_user_settings" ADD COLUMN "auto_branch" boolean DEFAULT true NOT NULL;