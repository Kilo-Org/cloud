import { and, inArray, lt, sql } from 'drizzle-orm';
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
/**
 * Bodies up to this size travel with the bounded scan: even a full row ceiling of them stays
 * within the byte budget. Larger bodies are measured in SQL and fetched only for the rows the
 * budget selects, so the isolate never holds more than the budget in row bodies.
 */
export const SESSION_METRICS_WINDOW_INLINE_BODY_BYTES = Math.floor(
  SESSION_METRICS_WINDOW_MAX_BYTES / SESSION_METRICS_WINDOW_MAX_ROWS
);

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

type WindowScanRow = ScannedRow & {
  body_bytes: number;
  dropped: number;
};

/**
 * A row whose body the scan projects away: R2-offloaded, larger than the per-row ceiling, or
 * empty. Its row still counts toward the row ceiling and marks the read partial, but the
 * isolate never receives a body it cannot use.
 */
const droppedBodySql = sql`(
  ${ingestItems.item_data_r2_key} IS NOT NULL
  OR length(CAST(${ingestItems.item_data} AS BLOB)) > ${SESSION_METRICS_WINDOW_MAX_ROW_BYTES}
  OR ${ingestItems.item_data} = ''
)`;

/**
 * The scan projects a body to the empty string when it is R2-offloaded or larger than
 * `SESSION_METRICS_WINDOW_MAX_ROW_BYTES`; the isolate never receives such a body whole.
 * `body_bytes` carries the SQLite BLOB byte length the projection already measures, so the
 * byte ceiling needs no JavaScript encoding of the row body.
 */
function windowColumns() {
  return {
    id: ingestItems.id,
    item_id: ingestItems.item_id,
    item_type: ingestItems.item_type,
    item_data: sql<string>`CASE
      WHEN ${droppedBodySql} THEN ''
      ELSE ${ingestItems.item_data}
    END`,
    body_bytes: sql<number>`CASE
      WHEN ${droppedBodySql} THEN 0
      ELSE length(CAST(${ingestItems.item_data} AS BLOB))
    END`,
  };
}

export function readSessionMetricsWindow(db: DrizzleSqliteDODatabase): SessionMetricsWindow {
  const rows: ScannedRow[] = [];
  const seenItemIds = new Set<string>();
  let droppedBody = false;
  let stoppedForBudget = false;
  let lastRowId: number | null = null;

  // One bounded scan reads at most the newest rows, with per-row drop and byte projections
  // computed in SQL. The isolate applies the cumulative byte budget over those metadata rows;
  // bodies omitted by the scan are fetched only for the rows that fit the budget.
  const scanned = db.all<WindowScanRow>(sql`SELECT
    ${ingestItems.id} AS id,
    ${ingestItems.item_id} AS item_id,
    ${ingestItems.item_type} AS item_type,
    CASE
      WHEN ${droppedBodySql}
        OR length(CAST(${ingestItems.item_data} AS BLOB)) > ${SESSION_METRICS_WINDOW_INLINE_BODY_BYTES}
      THEN ''
      ELSE ${ingestItems.item_data}
    END AS item_data,
    CASE
      WHEN ${droppedBodySql} THEN 0
      ELSE length(CAST(${ingestItems.item_data} AS BLOB))
    END AS body_bytes,
    CASE WHEN ${droppedBodySql} THEN 1 ELSE 0 END AS dropped
  FROM ${ingestItems}
  WHERE ${ingestItems.item_type} <> 'session_diff'
  ORDER BY ${ingestItems.id} DESC
  LIMIT ${SESSION_METRICS_WINDOW_MAX_ROWS}`);

  let rowsRead = 0;
  let consumedBytes = 0;
  const pendingBodyIds: number[] = [];
  for (const row of scanned) {
    rowsRead += 1;
    seenItemIds.add(row.item_id);
    lastRowId = row.id;
    if (row.dropped === 1) {
      droppedBody = true;
      continue;
    }
    if (consumedBytes + row.body_bytes > SESSION_METRICS_WINDOW_MAX_BYTES) {
      stoppedForBudget = true;
      break;
    }
    consumedBytes += row.body_bytes;
    rows.push({
      id: row.id,
      item_id: row.item_id,
      item_type: row.item_type,
      item_data: row.item_data,
    });
    if (row.item_data === '') pendingBodyIds.push(row.id);
  }
  if (pendingBodyIds.length > 0) {
    const bodyRows = db.all<{ id: number; item_data: string }>(sql`SELECT
      ${ingestItems.id} AS id,
      ${ingestItems.item_data} AS item_data
    FROM ${ingestItems}
    WHERE ${ingestItems.id} IN (${sql.raw(pendingBodyIds.join(', '))})`);
    const bodies = new Map(bodyRows.map(row => [row.id, row.item_data]));
    for (const row of rows) {
      if (row.item_data === '') row.item_data = bodies.get(row.id) ?? '';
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
    .select(windowColumns())
    .from(ingestItems)
    .where(inArray(ingestItems.item_id, ANCHOR_ITEM_IDS))
    .all();
  return rows.filter(row => !seenItemIds.has(row.item_id) && row.item_data !== '');
}
