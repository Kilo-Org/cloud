CREATE TABLE `audit_event` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_prune` (
	`id` integer PRIMARY KEY NOT NULL,
	`pruned_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_watermark` (
	`id` integer PRIMARY KEY NOT NULL,
	`relayed_seq` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `github_app_token` (
	`slot` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workload` text NOT NULL,
	`run_id` text NOT NULL,
	`run_attempt` text,
	`installation` text NOT NULL,
	`repositories` text NOT NULL,
	`permissions` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `github_app_token_workload_created` ON `github_app_token` (`workload`,`created_at`);--> statement-breakpoint
CREATE INDEX `github_app_token_run_created` ON `github_app_token` (`run_id`,`created_at`);