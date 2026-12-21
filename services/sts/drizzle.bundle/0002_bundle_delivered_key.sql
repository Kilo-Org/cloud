CREATE TABLE `bundle_delivered_key` (
	`seq` integer NOT NULL,
	`key` text NOT NULL,
	`own_folder` integer NOT NULL,
	PRIMARY KEY(`seq`, `key`),
	FOREIGN KEY (`seq`) REFERENCES `audit_event`(`seq`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "bundle_delivered_key_own_folder_check" CHECK("bundle_delivered_key"."own_folder" IN (0, 1))
);
--> statement-breakpoint
CREATE INDEX `bundle_delivered_key_key_seq` ON `bundle_delivered_key` (`key`,`seq`);