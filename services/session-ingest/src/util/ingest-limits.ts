// Durable Object SQL storage limits the maximum size of a string/BLOB/row to 2MiB.
// Use a safety margin so the stored row (which includes other columns/overhead)
// cannot exceed the platform limit.
export const MAX_INGEST_ITEM_BYTES = 2 * 1024 * 1024 - 64 * 1024;

// Items above this byte count are skipped during queue processing.
// Tracked incrementally during streaming parse — item is aborted as soon as it exceeds this.
export const MAX_SINGLE_ITEM_BYTES = 50 * 1024 * 1024;

// Shared policy for keeping one ingest RPC within conservative payload bounds.
export const INGEST_CHUNK_MAX_BYTES = 4 * 1024 * 1024;
export const INGEST_CHUNK_MAX_ITEMS = 128;

// Largest stored body one clone source window carries. The clone stages a window
// as one batch and digests its rows, so the window bounds the RPC payload, the
// staged batch, and the digest input at once.
export const CLONE_WINDOW_MAX_BYTES = 4 * 1024 * 1024;

// Largest whole request body the edge accepts for multipart R2 staging. This is
// independent of the queue consumer's per-item cap: a body can carry many items
// whose combined size exceeds MAX_SINGLE_ITEM_BYTES, and staging streams the body
// with flat memory while the consumer splits it into chunks and skips any single
// item above MAX_SINGLE_ITEM_BYTES.
export const STAGING_MAX_BYTES = 200 * 1024 * 1024;
