CREATE TABLE `event_log` (
	`event_id` text PRIMARY KEY NOT NULL,
	`event_type` text NOT NULL,
	`directory_id` text,
	`event_created_at` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_attempt_at` integer NOT NULL,
	`completed_at` integer,
	`result` text NOT NULL,
	`class` text,
	`status` integer,
	`code` text,
	`reason` text,
	`attempts` integer NOT NULL,
	`detail` text,
	`payload` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `event_log_last_attempt_idx` ON `event_log` (`last_attempt_at`);--> statement-breakpoint
CREATE INDEX `event_log_directory_idx` ON `event_log` (`directory_id`);