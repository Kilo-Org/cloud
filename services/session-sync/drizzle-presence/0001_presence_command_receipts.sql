CREATE TABLE `presence_command_receipts` (
	`command_id` text PRIMARY KEY NOT NULL,
	`tenant_type` text NOT NULL,
	`tenant_id` text NOT NULL,
	`instance_id` text NOT NULL,
	`status` text NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `presence_command_receipt_expiry_idx` ON `presence_command_receipts` (`expires_at`);
