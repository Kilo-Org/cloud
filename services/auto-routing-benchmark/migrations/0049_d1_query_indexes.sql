CREATE INDEX IF NOT EXISTS `IX_benchmark_profiles_running_run` ON `benchmark_profiles` (`run_id`) WHERE "benchmark_profiles"."status" = 'running';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `IX_benchmark_runs_router_kind_status_started` ON `benchmark_runs` (`router`,`kind`,`status`,`started_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `IX_benchmark_runs_kind_status_engine_completed` ON `benchmark_runs` (`kind`,`status`,`engine_identity`,`completed_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `IX_paid_benchmark_requests_owner_router_engine_status` ON `paid_benchmark_requests` (`owner_type`,`owner_id`,`router`,`engine_identity`,`status`);
