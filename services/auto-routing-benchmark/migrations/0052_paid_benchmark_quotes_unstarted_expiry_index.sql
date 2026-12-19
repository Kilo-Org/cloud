CREATE INDEX `IX_paid_benchmark_quotes_unstarted_expiry` ON `paid_benchmark_quotes` (`expires_at`) WHERE "paid_benchmark_quotes"."started_request_id" IS NULL;
