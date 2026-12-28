CREATE INDEX `IX_benchmark_profiles_current_status` ON `benchmark_profiles` (`router`,`engine_identity`,`repetitions`,`status`,`requested_at`,`model`,`variant`);
