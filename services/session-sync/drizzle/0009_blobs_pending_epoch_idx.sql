CREATE INDEX `blobs_pending_epoch_idx` ON `blobs` (`producer_epoch`,`bytes`) WHERE "blobs"."state" = 'pending';
