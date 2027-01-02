CREATE INDEX `ingest_items_item_data_r2_key_idx` ON `ingest_items` (`item_data_r2_key`) WHERE "ingest_items"."item_data_r2_key" IS NOT NULL;
