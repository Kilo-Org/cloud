CREATE INDEX `IX_paid_benchmark_quotes_unstarted_expires_at` ON `paid_benchmark_quotes` (`expires_at`,`id`) WHERE "paid_benchmark_quotes"."started_request_id" IS NULL;
