CREATE INDEX `IX_scheduler_chunks_live_pair` ON `scheduler_chunks` (`model`,`variant`,`run_id`,`status`) WHERE "scheduler_chunks"."status" IN ('queued', 'active');
