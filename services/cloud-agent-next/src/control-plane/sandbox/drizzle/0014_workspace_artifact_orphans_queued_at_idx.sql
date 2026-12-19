CREATE INDEX IF NOT EXISTS `workspace_artifact_orphans_queued_at_idx` ON `workspace_artifact_orphans` (`queued_at`,`object_key`);
