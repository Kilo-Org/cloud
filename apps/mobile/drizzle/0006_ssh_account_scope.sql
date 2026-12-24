ALTER TABLE `ssh_keys` ADD `account_user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_hosts` ADD `account_user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_known_hosts` ADD `account_user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_snippets` ADD `account_user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_forwards` ADD `account_user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
DROP INDEX `ssh_known_hosts_host_key`;
--> statement-breakpoint
CREATE UNIQUE INDEX `ssh_known_hosts_host_key` ON `ssh_known_hosts` (`account_user_id`,`host_pattern`,`key_algorithm`);
