CREATE INDEX `IX_paid_benchmark_request_cases_covered` ON `paid_benchmark_request_cases` (`request_id`,`model`,`variant`) WHERE "paid_benchmark_request_cases"."covered_by_kilo" = 1;
