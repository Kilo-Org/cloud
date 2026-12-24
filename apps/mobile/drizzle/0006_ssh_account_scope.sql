ALTER TABLE `ssh_keys` ADD `user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_hosts` ADD `user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_known_hosts` ADD `user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_snippets` ADD `user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `ssh_forwards` ADD `user_id` text DEFAULT '' NOT NULL;
--> statement-breakpoint
DROP INDEX `ssh_hosts_sort_order`;
--> statement-breakpoint
CREATE INDEX `ssh_hosts_sort_order` ON `ssh_hosts` (`user_id`,`sort_order`,`label`);
--> statement-breakpoint
DROP INDEX `ssh_known_hosts_host_key`;
--> statement-breakpoint
CREATE UNIQUE INDEX `ssh_known_hosts_host_key` ON `ssh_known_hosts` (`user_id`,`host_pattern`,`key_algorithm`);
--> statement-breakpoint
DROP INDEX `ssh_snippets_sort_order`;
--> statement-breakpoint
CREATE INDEX `ssh_snippets_sort_order` ON `ssh_snippets` (`user_id`,`host_id`,`sort_order`);
--> statement-breakpoint
DROP INDEX `ssh_forwards_host`;
--> statement-breakpoint
CREATE INDEX `ssh_forwards_host` ON `ssh_forwards` (`user_id`,`host_id`);
--> statement-breakpoint
DROP INDEX `ssh_forwards_bind`;
--> statement-breakpoint
CREATE UNIQUE INDEX `ssh_forwards_bind` ON `ssh_forwards` (`user_id`,`host_id`,`direction`,`bind_host`,`bind_port`);
