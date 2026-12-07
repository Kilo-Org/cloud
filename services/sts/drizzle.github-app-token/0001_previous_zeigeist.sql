PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_github_app_token` (
	`slot` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`workload` text NOT NULL,
	`run_id` text,
	`run_attempt` text,
	`installation` text NOT NULL,
	`repositories` text NOT NULL,
	`permissions` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_github_app_token`("slot", "workload", "run_id", "run_attempt", "installation", "repositories", "permissions", "state", "created_at", "expires_at") SELECT "slot", "workload", "run_id", "run_attempt", "installation", "repositories", "permissions", "state", "created_at", "expires_at" FROM `github_app_token`;--> statement-breakpoint
DROP TABLE `github_app_token`;--> statement-breakpoint
ALTER TABLE `__new_github_app_token` RENAME TO `github_app_token`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `github_app_token_workload_created` ON `github_app_token` (`workload`,`created_at`);--> statement-breakpoint
CREATE INDEX `github_app_token_run_created` ON `github_app_token` (`run_id`,`created_at`);
