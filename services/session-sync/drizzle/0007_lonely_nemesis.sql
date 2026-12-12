PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_blobs` (
	`hash` text NOT NULL,
	`attempt` text NOT NULL,
	`producer_epoch` integer DEFAULT 0 NOT NULL,
	`bytes` integer NOT NULL,
	`state` text NOT NULL,
	`deadline` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`hash`, `attempt`)
);
--> statement-breakpoint
INSERT INTO `__new_blobs`("hash", "attempt", "producer_epoch", "bytes", "state", "deadline", "created_at") SELECT "hash", "attempt", "producer_epoch", "bytes", "state", "deadline", "created_at" FROM `blobs`;--> statement-breakpoint
DROP TABLE `blobs`;--> statement-breakpoint
ALTER TABLE `__new_blobs` RENAME TO `blobs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `blobs_cleanup_idx` ON `blobs` (`deadline`,`hash`) WHERE "blobs"."state" <> 'ready';