CREATE INDEX `ingest_items_inline_message_id_idx` ON `ingest_items` (`id`) WHERE "ingest_items"."item_type" = 'message' AND "ingest_items"."item_data_r2_key" IS NULL;
