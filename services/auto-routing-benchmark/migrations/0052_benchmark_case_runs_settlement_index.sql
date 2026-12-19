CREATE INDEX `IX_benchmark_case_runs_settlement` ON `benchmark_case_runs` (`settlement_id`) WHERE "benchmark_case_runs"."settlement_id" IS NOT NULL;
