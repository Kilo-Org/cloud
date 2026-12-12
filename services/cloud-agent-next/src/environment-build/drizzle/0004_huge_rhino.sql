CREATE TABLE `build_requests` (
	`request_id` text PRIMARY KEY NOT NULL,
	`build_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `builds` ADD `admission` text;