CREATE TABLE `secret_reads` (
	`owner_type` text NOT NULL,
	`owner_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`owner_type`, `owner_id`)
);
