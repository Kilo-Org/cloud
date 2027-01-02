import { and, desc, inArray, lt, ne, sql } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

import { ingestItems } from '../db/sqlite-schema';

/**
 * Fixed read budget for the close-path metrics scan: at most the newest stored rows that fit
 * within the row and byte ceilings, so one emission costs a bounded amount of Durable Object
 * time and memory while the stored running cost total keeps the cost figure exact for any
 * session length once available. When no total is stored, the close path seeds it within this
 * same budget and falls back to the bounded window total if that seed cannot finish.
 */
export const SESSION_METRICS_WINDOW_MAX_ROWS = 2000;
export const SESSION_METRICS_WINDOW_MAX_BYTES = 8 * 1024 * 1024;
/**
 * A body larger than this contributes nothing to the counted figures, and its row still counts
 * toward the row ceiling.
 */
export const SESSION_METRICS_WINDOW_MAX_ROW_BYTES = 1024 * 1024;
const SESSION_METRICS_WINDOW_BATCH_ROWS = 16;

/**
 * The single-row items that carry the metrics anchors: the session time window and the platform
 * and organization identity. The scan reads them by their unique item id, so a read that covers
 * only part of a session still reports them.
 */
const ANCHOR_ITEM_IDS = ['session', 'kilo_meta'] as const;

/**
 * The item types the aggregation counts: `computeSessionMetrics` derives every figure from
 * `message` and `part` rows.
 */
const COUNTED_ITEM_TYPES = ['message', 'part'] as const;

export type SessionMetricsWindowRow = { item_type: string; item_data: string };

export type SessionMetricsWindow = {
  /** Stored rows the aggregation reads, oldest first. */
  rows: SessionMetricsWindowRow[];
  /** Stored rows the scan visited. Zero means the session holds no item row to describe. */
  rowCount: number;
  /**
   * True when the read left stored rows out of the counted figures: it stopped at a ceiling,
   * or it never lifted a body the projection excludes. The counted figures then describe part
   * of the session only.
   */
  bounded: boolean;
};

type ScannedRow = {
  id: number;
  item_id: string;
  item_type: string;
  item_data: string;
};

/**
 * The metadata scan measures each body's SQLite BLOB byte length once, so the byte ceiling
 * needs no JavaScript encoding of the row body. It never selects the body itself: bodies are
 * fetched only for the rows that fit the budget, keeping peak body retention within it.
 */
function windowColumns() {
  return {
    id: ingestItems.id,
    item_id: ingestItems.item_id,
    item_type: ingestItems.item_type,
    item_data_r2_key: ingestItems.item_data_r2_key,
    body_bytes: sql<number>`CASE
      WHEN ${ingestItems.item_data_r2_key} IS NOT NULL THEN 0
      ELSE length(CAST(${ingestItems.item_data} AS BLOB))
    END`,
  };
}

/**
 * Anchor bodies are single metadata rows, so they travel with the lookup. A body the projection
 * excludes (R2-offloaded or larger than `SESSION_METRICS_WINDOW_MAX_ROW_BYTES`) is blanked; the
 * isolate never receives such a body whole.
 */
function anchorColumns() {
  return {
    id: ingestItems.id,
    item_id: ingestItems.item_id,
    item_type: ingestItems.item_type,
    item_data: sql<string>`CASE
      WHEN ${ingestItems.item_data_r2_key} IS NOT NULL THEN ''
      WHEN length(CAST(${ingestItems.item_data} AS BLOB)) > ${SESSION_METRICS_WINDOW_MAX_ROW_BYTES} THEN ''
      ELSE ${ingestItems.item_data}
    END`,
  };
}

export function readSessionMetricsWindow(db: DrizzleSqliteDODatabase): SessionMetricsWindow {
  const accepted: Array<{ id: number; item_id: string; item_type: string }> = [];
  const seenItemIds = new Set<string>();
  let consumedBytes = 0;
  let rowsRead = 0;
  let droppedBody = false;
  let stoppedForBudget = false;
  let lastRowId: number | null = null;

  // Budget-aware metadata pages: stop issuing page queries as soon as the cumulative byte
  // budget is crossed, so large bodies cost only the page that crossed it rather than every
  // row up to the row ceiling. No page carries a body.
  while (rowsRead < SESSION_METRICS_WINDOW_MAX_ROWS) {
    const limit = Math.min(
      SESSION_METRICS_WINDOW_BATCH_ROWS,
      SESSION_METRICS_WINDOW_MAX_ROWS - rowsRead
    );
    const page = db
      .select(windowColumns())
      .from(ingestItems)
      .where(
        and(
          ne(ingestItems.item_type, 'session_diff'),
          lastRowId === null ? undefined : lt(ingestItems.id, lastRowId)
        )
      )
      .orderBy(desc(ingestItems.id))
      .limit(limit)
      .all();
    if (page.length === 0) break;

    for (const row of page) {
      rowsRead += 1;
      seenItemIds.add(row.item_id);
      lastRowId = row.id;
      const rowBytes = row.body_bytes;
      // A body the projection excludes (R2-offloaded, empty, or above the per-row ceiling)
      // contributes nothing. Its row still consumed a row of the ceiling.
      if (
        row.item_data_r2_key !== null ||
        rowBytes === 0 ||
        rowBytes > SESSION_METRICS_WINDOW_MAX_ROW_BYTES
      ) {
        droppedBody = true;
        continue;
      }
      if (consumedBytes + rowBytes > SESSION_METRICS_WINDOW_MAX_BYTES) {
        stoppedForBudget = true;
        break;
      }
      consumedBytes += rowBytes;
      accepted.push({ id: row.id, item_id: row.item_id, item_type: row.item_type });
    }
    if (stoppedForBudget) break;
    if (page.length < limit) break;
  }

  const rows: ScannedRow[] = [];
  if (accepted.length > 0) {
    const bodyRows = db.all<{ id: number; item_data: string }>(sql`SELECT
      ${ingestItems.id} AS id,
      ${ingestItems.item_data} AS item_data
    FROM ${ingestItems}
    WHERE ${ingestItems.id} IN (${sql.raw(accepted.map(row => row.id).join(', '))})`);
    const bodies = new Map(bodyRows.map(row => [row.id, row.item_data]));
    for (const row of accepted) {
      rows.push({
        id: row.id,
        item_id: row.item_id,
        item_type: row.item_type,
        item_data: bodies.get(row.id) ?? '',
      });
    }
  }

  // A read leaves stored rows out of the counted figures when a ceiling stopped it with older
  // rows left behind, or when a body was projected away: the figures then describe part of the
  // session only, and the caller treats them as partial.
  const rowsBeyondCeiling =
    rowsRead >= SESSION_METRICS_WINDOW_MAX_ROWS &&
    lastRowId !== null &&
    hasOlderCountedRow(db, lastRowId);
  const bounded = stoppedForBudget || droppedBody || rowsBeyondCeiling;
  // The anchors sit at their original row ids, so a long session pushes them below the read's
  // window; reading them by item id keeps the session duration, platform and organization in
  // the record whatever the read covered. Rows the read counted are deduplicated by item id.
  for (const row of readAnchorRows(db, seenItemIds)) rows.push(row);

  rows.sort((left, right) => left.id - right.id);
  return {
    rows: rows.map(row => ({ item_type: row.item_type, item_data: row.item_data })),
    rowCount: rowsRead,
    bounded,
  };
}

/**
 * Whether a stored row the aggregation counts (`message` or `part`) still sits below the read's
 * cursor. Single-row metadata items (`session`, `kilo_meta`, `model`, lifecycle and status
 * items) are not counted figures: the scan reads them by their unique item id, so their age
 * never makes a read partial.
 */
function hasOlderCountedRow(db: DrizzleSqliteDODatabase, id: number): boolean {
  const row = db
    .select({ id: ingestItems.id })
    .from(ingestItems)
    .where(and(inArray(ingestItems.item_type, COUNTED_ITEM_TYPES), lt(ingestItems.id, id)))
    .limit(1)
    .get();
  return row !== undefined;
}

function readAnchorRows(db: DrizzleSqliteDODatabase, seenItemIds: Set<string>): ScannedRow[] {
  const rows = db
    .select(anchorColumns())
    .from(ingestItems)
    .where(inArray(ingestItems.item_id, ANCHOR_ITEM_IDS))
    .all();
  return rows.filter(row => !seenItemIds.has(row.item_id) && row.item_data !== '');
}
