CREATE INDEX IF NOT EXISTS `IX_paid_benchmark_billing_outbox_request_pending` ON `paid_benchmark_billing_outbox` (`request_id`,`seq`) WHERE "paid_benchmark_billing_outbox"."status" = 'pending';
