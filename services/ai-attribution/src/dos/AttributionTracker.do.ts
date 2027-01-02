import { DurableObject } from 'cloudflare:workers';
import { retryable } from 'cloudflare:durable-objects';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { eq, and, sql, desc, count, getTableColumns, inArray } from 'drizzle-orm';
import { logger } from '../util/logger';
import {
  attributionsMetadata,
  linesAdded,
  linesRemoved,
  type AttributionsMetadataInsert,
  type AttributionsMetadataSelect,
  type LinesAddedInsert,
  type LinesAddedSelect,
  type LinesRemovedInsert,
  type LinesRemovedSelect,
} from '../db/sqlite-schema';
import migrations from '../../drizzle/migrations';
import type {
  AttributionsTrackRequestBody,
  AttributionDebugCursor,
  AttributionDebugData,
  AttributionDebugRow,
  AttributionSummary,
} from '../schemas';

export type {
  AttributionDebugCursor,
  AttributionDebugData,
  AttributionDebugRow,
  AttributionSummary,
} from '../schemas';

/**
 * The logical target a request asks about. Rows store these labels, so every read
 * and delete names the target it answers for.
 */
export type AttributionTarget = {
  organization_id: string;
  project_id: string;
  file_path: string;
};

export type AttributionDebugDataOptions = {
  branch?: string;
  limit?: number;
  cursor?: AttributionDebugCursor | null;
};

export type AttributionEventsPageOptions = {
  branch?: string;
  limit?: number;
  cursor?: AttributionDebugCursor | null;
};

export type AttributionEventsPage = {
  events: Array<{
    id: number;
    taskId: string | null;
    lineHashes: string[];
    lineHashCount: number;
  }>;
  nextCursor: AttributionDebugCursor | null;
};

/** Cloudflare Durable Objects SQLite allows at most 100 bound parameters per statement. */
const MAX_SQLITE_PARAMS = 99;
/** Upper bound for a paginated read, keeping one page's metadata and line lookups small. */
const MAX_PAGE_LIMIT = 200;
/** Default page size for the admin debug listing. */
const DEFAULT_DEBUG_PAGE_LIMIT = 50;
/** Default page size for the paginated attribution event listing. */
const DEFAULT_EVENT_PAGE_LIMIT = 50;
/** Upper bound on line records one paginated debug page returns per direction. */
export const MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION = 500;
/** Upper bound on line records one paginated event page returns across all events. */
export const MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS = 500;

/**
 * Upper bound on the joined rows one unpaginated event read materializes. One tracked request holds
 * at most `MAX_TRACK_BODY_BYTES`, so this covers many full-file events while keeping the object and
 * its caller far from their memory limits.
 */
export const MAX_ATTRIBUTION_EVENT_ROWS = 50_000;

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function validatePageLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_PAGE_LIMIT) {
    throw new RangeError(
      `Page limit must be a safe integer between 1 and ${MAX_PAGE_LIMIT}, received: ${limit}`
    );
  }
  return limit;
}

function groupLines<T extends { attributions_metadata_id: number }>(
  rows: readonly T[],
  groups: Map<number, T[]>
): void {
  for (const line of rows) {
    const group = groups.get(line.attributions_metadata_id);
    if (group) {
      group.push(line);
    } else {
      groups.set(line.attributions_metadata_id, [line]);
    }
  }
}

type DebugLineTable = typeof linesAdded | typeof linesRemoved;
type DebugLineRow = LinesAddedSelect | LinesRemovedSelect;

/**
 * Inserts every line for one direction in one bounded statement. The line array is
 * bound as JSON and expanded by SQLite, so the statement count does not grow with
 * the number of lines.
 */
function insertLineRows(
  db: DrizzleSqliteDODatabase,
  table: DebugLineTable,
  attributionId: number,
  lines: readonly { line_number: number; line_hash: string }[]
): void {
  if (lines.length === 0) {
    return;
  }

  const encoded = JSON.stringify(
    lines.map(line => ({ line_number: line.line_number, line_hash: line.line_hash }))
  );
  db.insert(table)
    .select(sql`
      SELECT NULL, ${attributionId}, json_extract(value, '$.line_number'), json_extract(value, '$.line_hash')
      FROM json_each(${encoded})
    `)
    .run();
}

/**
 * Loads the line rows for `metadataIds` in chunks that stay within the SQLite
 * parameter limit. With `maxRows` set, stops once that many rows are collected
 * and returns how many rows remain before the cap.
 */
function loadDebugLines(
  db: DrizzleSqliteDODatabase,
  table: DebugLineTable,
  metadataIds: readonly number[],
  maxRows: number | null,
  groups: Map<number, DebugLineRow[]>
): number {
  const source = table as typeof linesAdded;
  let remaining = maxRows ?? Number.POSITIVE_INFINITY;

  for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
    if (remaining <= 0) {
      break;
    }

    if (maxRows === null) {
      const rows = db
        .select(getTableColumns(source))
        .from(source)
        .where(inArray(source.attributions_metadata_id, ids))
        .orderBy(source.attributions_metadata_id, source.line_number)
        .all();
      groupLines(rows, groups);
    } else {
      const rows = db
        .select(getTableColumns(source))
        .from(source)
        .where(inArray(source.attributions_metadata_id, ids))
        .orderBy(desc(source.attributions_metadata_id), source.line_number, source.id)
        .limit(remaining)
        .all();
      remaining -= rows.length;
      groupLines(rows, groups);
    }
  }

  return remaining;
}

function loadDebugLineCounts(
  db: DrizzleSqliteDODatabase,
  table: DebugLineTable,
  metadataIds: readonly number[],
  counts: Map<number, number>
): void {
  const source = table as typeof linesAdded;
  for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
    const countRows = db
      .select({ id: source.attributions_metadata_id, count: count() })
      .from(source)
      .where(inArray(source.attributions_metadata_id, ids))
      .groupBy(source.attributions_metadata_id)
      .all();
    for (const row of countRows) {
      counts.set(row.id, Number(row.count));
    }
  }
}

type SummaryCounts = {
  attributions: number;
  linesAdded: number;
  linesRemoved: number;
  byStatus: Map<string, number>;
  byBranch: Map<string, number>;
};

function emptyCounts(): SummaryCounts {
  return {
    attributions: 0,
    linesAdded: 0,
    linesRemoved: 0,
    byStatus: new Map(),
    byBranch: new Map(),
  };
}

function addGroupCounts(
  counts: SummaryCounts,
  row: { status: string; branch: string; count: number | bigint }
): void {
  const value = Number(row.count);
  counts.attributions += value;
  counts.byStatus.set(row.status, (counts.byStatus.get(row.status) ?? 0) + value);
  counts.byBranch.set(row.branch, (counts.byBranch.get(row.branch) ?? 0) + value);
}

function summarize(counts: SummaryCounts): AttributionSummary {
  return {
    total_attributions: counts.attributions,
    total_lines_added: counts.linesAdded,
    total_lines_removed: counts.linesRemoved,
    by_status: Object.fromEntries(counts.byStatus),
    by_branch: Object.fromEntries(counts.byBranch),
  };
}

export class AttributionTrackerDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads: they only select rows and write no state, so a replay returns the same answer.
    // Every mutator stays unmarked: a replayed insert or delete would duplicate or destroy rows.
    retryable(
      this.prototype.getLinesAddedByHash,
      this.prototype.getAttributionEvents,
      this.prototype.getAttributionEventsPage,
      this.prototype.getDebugData
    );
  }
  /* oxlint-enable typescript/unbound-method */

  private db: DrizzleSqliteDODatabase;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    void this.ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      logger.info('Database migrated');
    });
  }

  clearAllData() {
    this.db.delete(linesAdded).run();
    this.db.delete(linesRemoved).run();
    this.db.delete(attributionsMetadata).run();
  }

  deleteAttribution(target: AttributionTarget, id: number): boolean {
    const existing = this.db
      .select({ id: attributionsMetadata.id })
      .from(attributionsMetadata)
      .where(
        and(
          eq(attributionsMetadata.id, id),
          eq(attributionsMetadata.organization_id, target.organization_id),
          eq(attributionsMetadata.project_id, target.project_id),
          eq(attributionsMetadata.file_path, target.file_path)
        )
      )
      .all();

    if (existing.length === 0) {
      return false;
    }

    this.db.delete(linesAdded).where(eq(linesAdded.attributions_metadata_id, id)).run();
    this.db.delete(linesRemoved).where(eq(linesRemoved.attributions_metadata_id, id)).run();
    this.db.delete(attributionsMetadata).where(eq(attributionsMetadata.id, id)).run();

    logger.info('Attribution deleted', { id });
    return true;
  }

  insertAttributionMetadata(data: AttributionsMetadataInsert): AttributionsMetadataSelect {
    return this.db.insert(attributionsMetadata).values(data).returning().get();
  }

  insertLinesAdded(data: LinesAddedInsert): LinesAddedSelect {
    return this.db.insert(linesAdded).values(data).returning().get();
  }

  insertLinesRemoved(data: LinesRemovedInsert): LinesRemovedSelect {
    return this.db.insert(linesRemoved).values(data).returning().get();
  }

  trackAttribution(
    params: AttributionsTrackRequestBody & { user_id: string; organization_id: string }
  ): AttributionsMetadataSelect & { linesAdded: number; linesRemoved: number } {
    const metadata = this.ctx.storage.transactionSync(() => {
      const inserted = this.insertAttributionMetadata(params);
      const attributionId = inserted.id;

      insertLineRows(this.db, linesAdded, attributionId, params.lines_added);
      insertLineRows(this.db, linesRemoved, attributionId, params.lines_removed);

      return inserted;
    });

    logger.info('Attribution tracked', {
      ...metadata,
      linesAdded: params.lines_added.length,
      linesRemoved: params.lines_removed.length,
    });

    return {
      ...metadata,
      linesAdded: params.lines_added.length,
      linesRemoved: params.lines_removed.length,
    };
  }

  /**
   * @deprecated Use getAttributionEvents() for flexible retention calculation
   */
  getLinesAddedByHash(target: AttributionTarget, branch?: string): Record<string, number[]> {
    const conditions = [
      eq(attributionsMetadata.status, 'accepted'),
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
    ];
    if (branch !== undefined) {
      conditions.push(eq(attributionsMetadata.branch, branch));
    }

    const rows = this.db
      .select({
        line_hash: linesAdded.line_hash,
        line_number: linesAdded.line_number,
      })
      .from(linesAdded)
      .innerJoin(
        attributionsMetadata,
        eq(linesAdded.attributions_metadata_id, attributionsMetadata.id)
      )
      .where(and(...conditions))
      .orderBy(linesAdded.line_hash, linesAdded.line_number)
      .all();

    const lineNumbersByHash = new Map<string, number[]>();
    for (const row of rows) {
      const lineNumbers = lineNumbersByHash.get(row.line_hash);
      if (lineNumbers) {
        lineNumbers.push(row.line_number);
      } else {
        lineNumbersByHash.set(row.line_hash, [row.line_number]);
      }
    }

    return Object.fromEntries(lineNumbersByHash);
  }

  /**
   * Events in (created_at, id) order. A target holding more than `MAX_ATTRIBUTION_EVENT_ROWS` joined
   * rows answers with its newest complete events only.
   */
  getAttributionEvents(
    target: AttributionTarget,
    branch?: string
  ): Array<{ id: number; taskId: string | null; lineHashes: string[] }> {
    const conditions = [
      eq(attributionsMetadata.status, 'accepted'),
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
    ];
    if (branch !== undefined) {
      conditions.push(eq(attributionsMetadata.branch, branch));
    }

    const rows = this.db
      .select({
        id: attributionsMetadata.id,
        task_id: attributionsMetadata.task_id,
        line_hash: linesAdded.line_hash,
      })
      .from(attributionsMetadata)
      .leftJoin(linesAdded, eq(linesAdded.attributions_metadata_id, attributionsMetadata.id))
      .where(and(...conditions))
      .orderBy(
        desc(attributionsMetadata.created_at),
        desc(attributionsMetadata.id),
        linesAdded.line_number
      )
      .limit(MAX_ATTRIBUTION_EVENT_ROWS + 1)
      .all();

    const events = new Map<number, { id: number; taskId: string | null; lineHashes: string[] }>();

    for (const row of rows) {
      let event = events.get(row.id);
      if (!event) {
        event = { id: row.id, taskId: row.task_id, lineHashes: [] };
        events.set(row.id, event);
      }
      if (row.line_hash !== null) {
        event.lineHashes.push(row.line_hash);
      }
    }

    const newestFirst = [...events.values()];
    if (rows.length > MAX_ATTRIBUTION_EVENT_ROWS) {
      // The limit can cut the oldest event short, so never serve that one as complete.
      newestFirst.pop();
      logger.warn('Attribution event read truncated to the newest events', {
        organization_id: target.organization_id,
        project_id: target.project_id,
        events: newestFirst.length,
      });
    }
    return newestFirst.reverse();
  }

  /**
   * A bounded page of events for `target`, returned in chronological (created_at, id) order.
   * Metadata is selected with keyset pagination on `idx_target_status_created_id`, and line
   * hashes are fetched only for the returned page's metadata ids in parameter-bounded chunks,
   * capped at `MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS` rows with each event's total count.
   */
  getAttributionEventsPage(
    target: AttributionTarget,
    options: AttributionEventsPageOptions = {}
  ): AttributionEventsPage {
    const cursor = options.cursor ?? null;
    const limit = validatePageLimit(options.limit ?? DEFAULT_EVENT_PAGE_LIMIT);

    const conditions = [
      eq(attributionsMetadata.status, 'accepted'),
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
    ];
    if (options.branch !== undefined) {
      conditions.push(eq(attributionsMetadata.branch, options.branch));
    }
    if (cursor) {
      conditions.push(
        sql`(${attributionsMetadata.created_at}, ${attributionsMetadata.id}) < (${cursor.created_at}, ${cursor.id})`
      );
    }

    const rows = this.db
      .select({
        id: attributionsMetadata.id,
        task_id: attributionsMetadata.task_id,
        created_at: attributionsMetadata.created_at,
      })
      .from(attributionsMetadata)
      .where(and(...conditions))
      .orderBy(desc(attributionsMetadata.created_at), desc(attributionsMetadata.id))
      .limit(limit + 1)
      .all();

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const lineHashesByEvent = new Map<number, string[]>();
    for (const row of pageRows) {
      lineHashesByEvent.set(row.id, []);
    }

    const pageIds = pageRows.map(row => row.id);
    const lineHashCounts = new Map<number, number>();
    let remainingLineRows = MAX_ATTRIBUTION_EVENT_PAGE_LINE_ROWS;
    for (const ids of chunked(pageIds, MAX_SQLITE_PARAMS)) {
      if (remainingLineRows <= 0) {
        break;
      }
      const lineRows = this.db
        .select({
          attributions_metadata_id: linesAdded.attributions_metadata_id,
          line_hash: linesAdded.line_hash,
        })
        .from(linesAdded)
        .where(inArray(linesAdded.attributions_metadata_id, ids))
        .orderBy(desc(linesAdded.attributions_metadata_id), linesAdded.line_number, linesAdded.id)
        .limit(remainingLineRows)
        .all();
      remainingLineRows -= lineRows.length;
      for (const line of lineRows) {
        lineHashesByEvent.get(line.attributions_metadata_id)?.push(line.line_hash);
      }
    }

    // Only when the cap is hit can an event's line hashes be incomplete, so the
    // full per-event counts are needed only in that case.
    if (remainingLineRows <= 0) {
      loadDebugLineCounts(this.db, linesAdded, pageIds, lineHashCounts);
    }

    const events = pageRows
      .slice()
      .reverse()
      .map(row => {
        const lineHashes = lineHashesByEvent.get(row.id) ?? [];
        return {
          id: row.id,
          taskId: row.task_id,
          lineHashes,
          lineHashCount: lineHashCounts.get(row.id) ?? lineHashes.length,
        };
      });
    const oldest = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && oldest ? { created_at: oldest.created_at, id: oldest.id } : null;

    return { events, nextCursor };
  }

  /**
   * A bounded page of attributions for `target`, ordered by (created_at DESC, id DESC).
   * Without a limit or cursor it serves the unfiltered listing pre-pagination
   * callers expect. `summary` describes the selected target (and optional branch),
   * while `instance_summary` keeps the totals of the whole object, which another
   * target sharing this instance contributes to.
   */
  getDebugData(
    target: AttributionTarget,
    options: AttributionDebugDataOptions = {}
  ): AttributionDebugData {
    const cursor = options.cursor ?? null;
    // A caller that never requested pagination (the pre-pagination web client)
    // keeps the unfiltered listing it always received. A limit or cursor opts
    // into bounded pages.
    const paginated = options.limit !== undefined || cursor !== null;
    const limit = paginated ? validatePageLimit(options.limit ?? DEFAULT_DEBUG_PAGE_LIMIT) : null;

    const targetConditions = [
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
    ];
    if (options.branch !== undefined) {
      targetConditions.push(eq(attributionsMetadata.branch, options.branch));
    }

    const targetGroupRows = this.db
      .select({
        status: attributionsMetadata.status,
        branch: attributionsMetadata.branch,
        count: count(),
      })
      .from(attributionsMetadata)
      .where(and(...targetConditions))
      .groupBy(attributionsMetadata.status, attributionsMetadata.branch)
      .all();
    const instanceGroupRows = this.db
      .select({
        status: attributionsMetadata.status,
        branch: attributionsMetadata.branch,
        count: count(),
      })
      .from(attributionsMetadata)
      .groupBy(attributionsMetadata.status, attributionsMetadata.branch)
      .all();

    const targetCounts = emptyCounts();
    for (const row of targetGroupRows) {
      addGroupCounts(targetCounts, row);
    }
    const instanceCounts = emptyCounts();
    for (const row of instanceGroupRows) {
      addGroupCounts(instanceCounts, row);
    }

    let metadataRows: AttributionsMetadataSelect[];
    let hasMore = false;
    if (limit === null) {
      metadataRows = this.db
        .select()
        .from(attributionsMetadata)
        .where(and(...targetConditions))
        .orderBy(desc(attributionsMetadata.created_at), desc(attributionsMetadata.id))
        .all();
    } else {
      const pageConditions = [...targetConditions];
      if (cursor) {
        pageConditions.push(
          sql`(${attributionsMetadata.created_at}, ${attributionsMetadata.id}) < (${cursor.created_at}, ${cursor.id})`
        );
      }

      const fetched = this.db
        .select()
        .from(attributionsMetadata)
        .where(and(...pageConditions))
        .orderBy(desc(attributionsMetadata.created_at), desc(attributionsMetadata.id))
        .limit(limit + 1)
        .all();

      hasMore = fetched.length > limit;
      metadataRows = hasMore ? fetched.slice(0, limit) : fetched;
    }

    const linesAddedByAttribution = new Map<number, DebugLineRow[]>();
    const linesRemovedByAttribution = new Map<number, DebugLineRow[]>();
    const linesAddedCounts = new Map<number, number>();
    const linesRemovedCounts = new Map<number, number>();
    const metadataIds = metadataRows.map(row => row.id);

    if (limit === null) {
      loadDebugLines(this.db, linesAdded, metadataIds, null, linesAddedByAttribution);
      loadDebugLines(this.db, linesRemoved, metadataIds, null, linesRemovedByAttribution);
    } else {
      const remainingAdded = loadDebugLines(
        this.db,
        linesAdded,
        metadataIds,
        MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION,
        linesAddedByAttribution
      );
      const remainingRemoved = loadDebugLines(
        this.db,
        linesRemoved,
        metadataIds,
        MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION,
        linesRemovedByAttribution
      );

      // Only when a direction hits the cap can rows be truncated, so the
      // full per-attribution counts are needed only for that direction.
      if (remainingAdded === 0) {
        loadDebugLineCounts(this.db, linesAdded, metadataIds, linesAddedCounts);
      }
      if (remainingRemoved === 0) {
        loadDebugLineCounts(this.db, linesRemoved, metadataIds, linesRemovedCounts);
      }
    }

    if (limit === null) {
      for (const rows of linesAddedByAttribution.values()) {
        targetCounts.linesAdded += rows.length;
      }
      for (const rows of linesRemovedByAttribution.values()) {
        targetCounts.linesRemoved += rows.length;
      }
    } else {
      const targetAdded = this.db
        .select({ count: count() })
        .from(linesAdded)
        .innerJoin(
          attributionsMetadata,
          eq(linesAdded.attributions_metadata_id, attributionsMetadata.id)
        )
        .where(and(...targetConditions))
        .all();
      const targetRemoved = this.db
        .select({ count: count() })
        .from(linesRemoved)
        .innerJoin(
          attributionsMetadata,
          eq(linesRemoved.attributions_metadata_id, attributionsMetadata.id)
        )
        .where(and(...targetConditions))
        .all();
      targetCounts.linesAdded = Number(targetAdded[0]?.count ?? 0);
      targetCounts.linesRemoved = Number(targetRemoved[0]?.count ?? 0);
    }

    const instanceHoldsOnlyTarget =
      options.branch === undefined && instanceCounts.attributions === targetCounts.attributions;
    if (instanceHoldsOnlyTarget) {
      instanceCounts.linesAdded = targetCounts.linesAdded;
      instanceCounts.linesRemoved = targetCounts.linesRemoved;
    } else {
      const instanceAdded = this.db.select({ count: count() }).from(linesAdded).all();
      const instanceRemoved = this.db.select({ count: count() }).from(linesRemoved).all();
      instanceCounts.linesAdded = Number(instanceAdded[0]?.count ?? 0);
      instanceCounts.linesRemoved = Number(instanceRemoved[0]?.count ?? 0);
    }

    const attributions: AttributionDebugRow[] = metadataRows.map(metadata => {
      const added = linesAddedByAttribution.get(metadata.id) ?? [];
      const removed = linesRemovedByAttribution.get(metadata.id) ?? [];
      if (limit === null) {
        return {
          ...metadata,
          lines_added: added,
          lines_removed: removed,
        };
      }
      return {
        ...metadata,
        lines_added: added,
        lines_removed: removed,
        lines_added_count: linesAddedCounts.get(metadata.id) ?? added.length,
        lines_removed_count: linesRemovedCounts.get(metadata.id) ?? removed.length,
      };
    });
    const last = metadataRows[metadataRows.length - 1];
    const nextCursor = hasMore && last ? { created_at: last.created_at, id: last.id } : null;

    return {
      attributions,
      summary: summarize(targetCounts),
      instance_summary: summarize(instanceCounts),
      nextCursor,
    };
  }
}

/**
 * The instance name for a target. It joins the labels, so two different targets
 * can land on one instance; every operation therefore carries its own target and
 * acts only on the rows that match it.
 */
export function attributionTrackerKey(target: AttributionTarget): string {
  return `${target.organization_id}/${target.project_id}/${target.file_path}`;
}

export function getAttributionTrackerDO(
  env: Env,
  target: AttributionTarget
): DurableObjectStub<AttributionTrackerDO> {
  const id = env.ATTRIBUTION_TRACKER.idFromName(attributionTrackerKey(target));
  return env.ATTRIBUTION_TRACKER.get(id);
}
