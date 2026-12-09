CREATE TABLE `workspace_prepare_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`issued_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`git_host` text,
	`network_secret_names` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `workspace_spec` ADD `prepare_spec_json` text;