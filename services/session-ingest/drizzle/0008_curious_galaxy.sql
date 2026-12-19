CREATE INDEX `ingest_items_item_type_id_item_id_idx` ON `ingest_items` (`item_type`,`id`,`item_id`) WHERE item_type = 'message';--> statement-breakpoint
CREATE INDEX `ingest_items_item_type_ingested_at_id_idx` ON `ingest_items` (`item_type`,`ingested_at`,`id`) WHERE item_type = 'message';
