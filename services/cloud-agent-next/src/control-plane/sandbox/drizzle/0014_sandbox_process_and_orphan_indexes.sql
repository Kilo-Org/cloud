CREATE INDEX `sandbox_processes_pending_signal_idx` ON `sandbox_processes` (`status`,`pending_signal`) WHERE `pending_signal` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `sandbox_processes_pending_signal_request_id_idx` ON `sandbox_processes` (`pending_signal_request_id`) WHERE `pending_signal_request_id` IS NOT NULL;--> statement-breakpoint
CREATE INDEX `workspace_artifact_orphans_queued_at_object_key_idx` ON `workspace_artifact_orphans` (`queued_at`,`object_key`);
