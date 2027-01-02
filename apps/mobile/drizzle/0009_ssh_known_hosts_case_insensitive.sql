-- Host names compare without case, so a second pin for the same account,
-- host and algorithm may differ only by letter case. Refuse those writes at
-- the table boundary, and leave any rows that already exist in place.
CREATE TRIGGER `ssh_known_hosts_host_key_insert`
BEFORE INSERT ON `ssh_known_hosts`
WHEN EXISTS (
  SELECT 1 FROM `ssh_known_hosts` existing
  WHERE existing.`account_id` = NEW.`account_id`
    AND lower(existing.`host_pattern`) = lower(NEW.`host_pattern`)
    AND existing.`key_algorithm` = NEW.`key_algorithm`
)
BEGIN
  SELECT RAISE(ABORT, 'ssh_known_hosts: host pattern and algorithm are already trusted');
END;
--> statement-breakpoint
CREATE TRIGGER `ssh_known_hosts_host_key_update`
BEFORE UPDATE OF `account_id`, `host_pattern`, `key_algorithm` ON `ssh_known_hosts`
WHEN EXISTS (
  SELECT 1 FROM `ssh_known_hosts` existing
  WHERE existing.`id` <> NEW.`id`
    AND existing.`account_id` = NEW.`account_id`
    AND lower(existing.`host_pattern`) = lower(NEW.`host_pattern`)
    AND existing.`key_algorithm` = NEW.`key_algorithm`
)
BEGIN
  SELECT RAISE(ABORT, 'ssh_known_hosts: host pattern and algorithm are already trusted');
END;
