ALTER TABLE `sandbox_processes` ADD `timed_out` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sandbox_processes` ADD `error` text;