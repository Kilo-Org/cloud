CREATE TABLE `workspace_scm_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`allocation_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`grant_json` text NOT NULL
);
