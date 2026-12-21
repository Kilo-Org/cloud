ALTER TABLE `requests` ADD `idempotency_key` text;--> statement-breakpoint
CREATE INDEX `idx_requests_idempotency_key_status` ON `requests` (`idempotency_key`,`process_status`);