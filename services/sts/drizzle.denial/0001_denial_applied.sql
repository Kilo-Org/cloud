CREATE TABLE `denial_applied` (
	`batch_id` text NOT NULL,
	`minute` text NOT NULL,
	`key` text NOT NULL,
	`count` integer NOT NULL,
	`applied_at` integer NOT NULL,
	PRIMARY KEY(`batch_id`, `minute`, `key`)
);
