import { and, gte, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm';
import { ingestItems, ingestMeta } from './sqlite-schema';

export const QUEUE_TERMINAL_PREFIX = 'terminalIngestUpload/';
// The next BINARY key after every key prefixed with QUEUE_TERMINAL_PREFIX: incrementing the
// trailing `/` (0x2f) to `0` (0x30) gives a half-open upper bound for the TEXT primary key.
export const QUEUE_TERMINAL_PREFIX_END = 'terminalIngestUpload0';

/**
 * References to stored R2 keys. The explicit IS NOT NULL lets SQLite match the partial
 * `ingest_items_item_data_r2_key_idx` index at prepare time; NULL IN (...) is never true.
 */
export function r2KeyReferenceWhere(keys: string[]): SQL {
  return and(
    isNotNull(ingestItems.item_data_r2_key),
    inArray(ingestItems.item_data_r2_key, keys)
  ) as SQL;
}

/**
 * Expired `terminalIngestUpload/` markers. A half-open key range on the BINARY TEXT primary
 * key replaces a non-sargable LIKE prefix scan and matches exact-case markers only.
 */
export function expiredTerminalUploadMarkerWhere(now: number): SQL {
  return and(
    gte(ingestMeta.key, QUEUE_TERMINAL_PREFIX),
    lt(ingestMeta.key, QUEUE_TERMINAL_PREFIX_END),
    sql`CAST(${ingestMeta.value} AS INTEGER) <= ${now}`
  ) as SQL;
}
