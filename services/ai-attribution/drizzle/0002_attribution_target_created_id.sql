CREATE INDEX IF NOT EXISTS `idx_target_created_id` ON `attributions_metadata` (`organization_id`,`project_id`,`file_path`,`created_at`,`id`);
