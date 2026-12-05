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
CREATE TABLE `db_migration_lease` (
	`slot` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`lease_id` text NOT NULL,
	`workload` text NOT NULL,
	`caller` text NOT NULL,
	`run_id` text NOT NULL,
	`run_attempt` text,
	`target` text NOT NULL,
	`role_name` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`ended_at` integer,
	`drop_cause` text,
	`drop_retry_at` integer,
	`drop_attempts` integer DEFAULT 0 NOT NULL,
	`drop_failure_audited` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `db_migration_lease_lease_id_unique` ON `db_migration_lease` (`lease_id`);--> statement-breakpoint
CREATE INDEX `db_migration_lease_workload_created` ON `db_migration_lease` (`workload`,`created_at`);--> statement-breakpoint
CREATE INDEX `db_migration_lease_run_created` ON `db_migration_lease` (`workload`,`run_id`,`created_at`);