ALTER TABLE `created_sessions` ADD `title` text;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `status` text;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `status_updated_at` integer;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `updated_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `last_activity_at` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `cloud_agent_session_id` text;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `created_on_platform` text;--> statement-breakpoint
ALTER TABLE `created_sessions` ADD `deleted_at` integer;--> statement-breakpoint
CREATE INDEX `created_sessions_activity` ON `created_sessions` (`tenant_type`,`tenant_id`,"last_activity_at" desc,"target" desc);--> statement-breakpoint
CREATE INDEX `created_sessions_cloud_agent` ON `created_sessions` (`cloud_agent_session_id`) WHERE "created_sessions"."cloud_agent_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `created_sessions_active` ON `created_sessions` (`tenant_type`,`tenant_id`,`status`) WHERE "created_sessions"."status" IN ('busy', 'question', 'permission', 'retry');