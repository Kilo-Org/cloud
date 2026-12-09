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
	`last_seq` integer DEFAULT 0 NOT NULL,
	`pending_signal` text,
	`pending_signal_expires_at` integer,
	`updated_at` integer NOT NULL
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
