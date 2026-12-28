ALTER TABLE `case_results` ADD `copied_from_run_id` text;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `total_cost_usd` real;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `measured_cases` integer;
--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `errored_cases` integer;
