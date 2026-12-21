CREATE INDEX IF NOT EXISTS `idx_target_status_created_id` ON `attributions_metadata` (`organization_id`,`project_id`,`file_path`,`status`,`created_at`,`id`);
