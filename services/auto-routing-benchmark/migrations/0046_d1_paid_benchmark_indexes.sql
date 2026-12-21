CREATE INDEX `IX_case_results_slot` ON `case_results` (`model`,`variant`,`rep`,`case_id`,`run_id`) WHERE "case_results"."error" IS NULL AND "case_results"."timed_out" = 0 AND "case_results"."exit_code" = 0;
--> statement-breakpoint
CREATE INDEX `IX_pending_decider_outputs_slot` ON `pending_decider_outputs` (`model`,`variant`,`rep`,`case_id`,`run_id`);
--> statement-breakpoint
CREATE INDEX `IX_paid_benchmark_request_cases_failed_case` ON `paid_benchmark_request_cases` (`engine_identity`,`model`,`variant`,`rep`,`case_id`) WHERE "paid_benchmark_request_cases"."status" = 'failed';
--> statement-breakpoint
CREATE TABLE `paid_benchmark_display_backfill` (
	`request_id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- Queue the live/paused requests whose display rows may pre-date the incremental
-- propagation (removed per-poll sync). This scans only the small request table; the worker
-- drains the queue one bounded page of requests per scheduled tick with each request's own
-- sync statements, so the migration never scans or rewrites the wide display table.
INSERT OR IGNORE INTO `paid_benchmark_display_backfill` (`request_id`)
SELECT `id` FROM `paid_benchmark_requests`
WHERE `status` IN ('preparing', 'active', 'paused');
