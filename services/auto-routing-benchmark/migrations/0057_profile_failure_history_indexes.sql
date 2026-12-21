CREATE INDEX IF NOT EXISTS `IX_benchmark_profiles_unavailable_run` ON `benchmark_profiles` (`run_id`,`model`,`variant`) WHERE "benchmark_profiles"."status" = 'unavailable';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `IX_profile_attempt_history_pair_outcome_time` ON `profile_attempt_history` (`router`,`model`,`variant`,`engine_identity`,`outcome`,`attempted_at`,`run_id`);
