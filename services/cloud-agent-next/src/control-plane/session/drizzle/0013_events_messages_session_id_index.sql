CREATE INDEX `idx_events_messages_session_id` ON `events` (`session_id`,`id`) WHERE "events"."entity_id" >= 'message/' AND "events"."entity_id" < 'message0';
