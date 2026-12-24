CREATE INDEX `created_sessions_session_live` ON `created_sessions` (`session_id`,`tenant_type`,`tenant_id`) WHERE "created_sessions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_activity_live` ON `created_sessions` (`tenant_type`,`tenant_id`,"last_activity_at" desc,"target" desc) WHERE "created_sessions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_tenant_newest_live` ON `created_sessions` (`tenant_type`,`tenant_id`,"created_at" desc,"target" desc) WHERE "created_sessions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_newest_live` ON `created_sessions` ("created_at" desc,"target" desc) WHERE "created_sessions"."deleted_at" IS NULL;
