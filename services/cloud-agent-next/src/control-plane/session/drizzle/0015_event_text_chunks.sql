CREATE INDEX `idx_event_text_chunks_event_id_id` ON `event_text_chunks` (`event_id`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_event_text_chunks_mutation_cursor` ON `event_text_chunks` (`mutation_cursor`);
