CREATE INDEX IF NOT EXISTS `IX_paid_benchmark_quotes_expires_unstarted` ON `paid_benchmark_quotes` (`expires_at`) WHERE "paid_benchmark_quotes"."started_request_id" IS NULL;
