ALTER TABLE `allocation` ADD `startup_failure_retry_until` integer;--> statement-breakpoint
ALTER TABLE `allocation` ADD `startup_failure_retry_attempts` integer DEFAULT 0 NOT NULL;