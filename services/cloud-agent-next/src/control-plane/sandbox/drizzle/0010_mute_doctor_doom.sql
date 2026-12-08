ALTER TABLE `allocation` ADD `create_storage_retry_until` integer;--> statement-breakpoint
ALTER TABLE `allocation` ADD `create_storage_retry_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `allocation` ADD `create_storage_retry_paused` integer DEFAULT false NOT NULL;