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
CREATE TABLE `read_proxy_token` (
	`token_id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`subject` text NOT NULL,
	`service` text NOT NULL,
	`name` text NOT NULL,
	`last_four` text NOT NULL,
	`permission_generation` integer NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`revoked_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `read_proxy_token_token_hash_unique` ON `read_proxy_token` (`token_hash`);--> statement-breakpoint
CREATE INDEX `idx_read_proxy_token_subject_service` ON `read_proxy_token` (`subject`,`service`);--> statement-breakpoint
CREATE INDEX `idx_read_proxy_token_expires_at` ON `read_proxy_token` (`expires_at`);--> statement-breakpoint
CREATE TABLE `revocation_operation` (
	`operation_id` text PRIMARY KEY NOT NULL,
	`subject` text NOT NULL,
	`max_generation` integer NOT NULL,
	`applied_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `subject_revocation_floor` (
	`subject` text PRIMARY KEY NOT NULL,
	`min_generation` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `token_rate_window` (
	`token_id` text PRIMARY KEY NOT NULL,
	`window_start_ms` integer NOT NULL,
	`count` integer NOT NULL
);
