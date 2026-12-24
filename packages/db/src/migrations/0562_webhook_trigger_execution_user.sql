ALTER TABLE "cloud_agent_webhook_triggers" ADD COLUMN "execution_user_id" text;--> statement-breakpoint
CREATE INDEX "IDX_cloud_agent_webhook_triggers_execution_user" ON "cloud_agent_webhook_triggers" USING btree ("execution_user_id");
