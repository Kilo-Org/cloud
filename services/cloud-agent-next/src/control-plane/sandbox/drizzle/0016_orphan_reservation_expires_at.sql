ALTER TABLE `workspace_artifact_orphans` ADD `reservation_expires_at` integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `workspace_artifact_orphans_reservation_expires_at_idx` ON `workspace_artifact_orphans` (`reservation_expires_at`) WHERE `reservation_expires_at` IS NOT NULL;
