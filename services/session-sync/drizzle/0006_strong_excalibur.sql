PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_session` (
	`key` integer PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`tenant_type` text NOT NULL,
	`tenant_id` text NOT NULL,
	`creator_id` text NOT NULL,
	`source_id` text,
	`producer_epoch` integer DEFAULT 0 NOT NULL,
	`hosted_allocation_id` text,
	`last_transition_id` text,
	`run_batches` integer DEFAULT 0 NOT NULL,
	`retention_policy` text DEFAULT 'idle_90d' NOT NULL,
	`cloud_agent_session_id` text,
	`created_on_platform` text,
	`title_override` text,
	`last_activity_at` integer,
	`position` integer NOT NULL,
	`revision` integer NOT NULL,
	`batches` integer NOT NULL,
	`entity_count` integer NOT NULL,
	`inline_bytes` integer NOT NULL,
	`blob_bytes` integer NOT NULL,
	`tenant_lease` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_write_at` integer DEFAULT 0 NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
INSERT INTO `__new_session`("key", "session_id", "tenant_type", "tenant_id", "creator_id", "source_id", "position", "revision", "batches", "entity_count", "inline_bytes", "blob_bytes", "tenant_lease", "created_at", "updated_at", "last_write_at", "deleted_at") SELECT "key", "session_id", "tenant_type", "tenant_id", "creator_id", "source_id", "position", "revision", "batches", "entity_count", "inline_bytes", "blob_bytes", "tenant_lease", "created_at", "updated_at", "last_write_at", "deleted_at" FROM `session`;--> statement-breakpoint
DROP TABLE `session`;--> statement-breakpoint
ALTER TABLE `__new_session` RENAME TO `session`;--> statement-breakpoint
UPDATE `session` SET `run_batches` = (SELECT COUNT(*) FROM `receipts`);--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `blobs` ADD `producer_epoch` integer DEFAULT 0 NOT NULL;
