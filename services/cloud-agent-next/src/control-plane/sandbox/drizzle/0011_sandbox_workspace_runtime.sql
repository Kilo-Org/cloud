CREATE TABLE `sandbox_processes` (
	`pid` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`request_sha256` text,
	`argv_json` text NOT NULL,
	`cwd` text,
	`status` text NOT NULL,
	`allocation_generation` text,
	`started_at` integer,
	`ended_at` integer,
	`exit_code` integer,
	`signal` text,
	`timed_out` integer DEFAULT false NOT NULL,
	`error` text,
	`last_seq` integer DEFAULT 0 NOT NULL,
	`pending_signal` text,
	`pending_signal_expires_at` integer,
	`pending_signal_request_id` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sandbox_processes_idempotency_key_idx` ON `sandbox_processes` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `sandbox_processes_status_ended_at_idx` ON `sandbox_processes` (`status`,`ended_at`);--> statement-breakpoint
CREATE TABLE `workspace_prepare_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`issued_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`git_host` text,
	`network_secret_names` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_spec` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`contract` text NOT NULL,
	`harness` text NOT NULL,
	`origin` text,
	`idle_timeout_ms` integer,
	`spec_json` text NOT NULL,
	`prepare_spec_json` text,
	`spec_revision` integer DEFAULT 0 NOT NULL,
	`desired_state` text DEFAULT 'stopped' NOT NULL,
	`allocation_generation` text,
	`prepare_attempt` integer DEFAULT 0 NOT NULL,
	`prepare_deadline_at` integer,
	`ready_generation` text,
	`setup_executed_generation` text,
	`last_error` text,
	`updated_at` integer NOT NULL
);
