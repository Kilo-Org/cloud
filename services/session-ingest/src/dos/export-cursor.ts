import { and, isNotNull, isNull, gt, or, sql, type lt } from 'drizzle-orm';
import { ingestItems } from '../db/sqlite-schema';

export type IngestOrderCursor = { ingestedAt: number | null; id: number };

export function afterIngestOrderCursor(cursor: IngestOrderCursor) {
  if (cursor.ingestedAt === null) {
    return or(
      and(isNull(ingestItems.ingested_at), gt(ingestItems.id, cursor.id)),
      isNotNull(ingestItems.ingested_at)
    );
  }

  return sql`(${ingestItems.ingested_at}, ${ingestItems.id}) > (${cursor.ingestedAt}, ${cursor.id})`;
}

export function ingestOrderCursor(row: {
  ingested_at: number | null;
  id: number;
}): IngestOrderCursor {
  return { ingestedAt: row.ingested_at, id: row.id };
}

/**
 * Filter for one export message page. Unary `+` disqualifies
 * `ingest_items_item_type_item_id_idx` so SQLite scans
 * `ingest_items_ingested_at_id_idx` directly in `ORDER BY ingested_at, id` order
 * instead of sorting every message's `item_data` blob into a temporary B-tree on
 * every page.
 */
export function exportMessagePageWhere(
  ingestedBeforeCondition: ReturnType<typeof lt> | undefined,
  msgCursor: IngestOrderCursor | undefined
) {
  return and(
    sql`+${ingestItems.item_type} = 'message'`,
    ingestedBeforeCondition,
    msgCursor ? afterIngestOrderCursor(msgCursor) : undefined
  );
}
