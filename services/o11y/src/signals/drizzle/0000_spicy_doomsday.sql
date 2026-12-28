CREATE TABLE `signal_baseline` (
	`id` integer PRIMARY KEY NOT NULL,
	`started_at_ms` integer NOT NULL,
	`backfilled_from_ms` integer NOT NULL,
	`backfill_failures` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `signal_deployments` (
	`project` text PRIMARY KEY NOT NULL,
	`deployment_id` text NOT NULL,
	`started_at_ms` integer,
	`prior_deployment_id` text
);
--> statement-breakpoint
CREATE TABLE `signal_episodes` (
	`fingerprint` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`episode_json` text NOT NULL,
	`finding_json` text NOT NULL,
	`dispatched_open` integer NOT NULL,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `signal_refusal_keys` (
	`refusal_key` text PRIMARY KEY NOT NULL,
	`first_seen_at_ms` integer NOT NULL,
	`last_seen_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `signal_run_lease` (
	`id` integer PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`expires_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `signal_served_routes` (
	`route_key` text PRIMARY KEY NOT NULL,
	`first_seen_at_ms` integer NOT NULL,
	`last_seen_at_ms` integer NOT NULL,
	`last_ok_at_ms` integer
);
