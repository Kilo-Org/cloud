CREATE INDEX `created_sessions_session_id` ON `created_sessions` (`session_id`) WHERE "created_sessions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_tenant_newest` ON `created_sessions` (`tenant_type`,`tenant_id`,"created_at" desc,"target" desc) WHERE "created_sessions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_cloud_agent_activity` ON `created_sessions` (`tenant_type`,`tenant_id`,"last_activity_at" desc,"target" desc) WHERE "created_sessions"."cloud_agent_session_id" IS NOT NULL AND "created_sessions"."deleted_at" IS NULL;
