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
import type { AttributionsTrackRequestBody } from '../schemas';

/**
 * The logical target a request asks about. Rows store these labels, so every read
 * and delete names the target it answers for.
 */
export type AttributionTarget = {
  organization_id: string;
  project_id: string;
  file_path: string;
};

/** Totals over a set of stored attributions. */
export type AttributionSummary = {
  total_attributions: number;
  total_lines_added: number;
  total_lines_removed: number;
  by_status: Record<string, number>;
  by_branch: Record<string, number>;
};

/** One stored attribution with its line records, as the debug listing serves it. */
export type AttributionDebugRow = AttributionsMetadataSelect & {
  lines_added: LinesAddedSelect[];
  lines_removed: LinesRemovedSelect[];
  /**
   * Full stored line counts, present on paginated pages where the returned
   * line arrays are capped.
   */
  lines_added_count?: number;
  lines_removed_count?: number;
};

/** Keyset cursor for paginated debug listings, ordered by (created_at DESC, id DESC). */
export type AttributionDebugCursor = {
  created_at: string;
  id: number;
};

export type AttributionDebugDataOptions = {
  branch?: string;
  limit?: number;
  cursor?: AttributionDebugCursor | null;
};

export type AttributionDebugData = {
  attributions: AttributionDebugRow[];
  summary: AttributionSummary;
  instance_summary: AttributionSummary;
  nextCursor: AttributionDebugCursor | null;
};

/** Keyset cursor for paginated attribution event reads, ordered by (created_at, id). */
export type AttributionEventsCursor = {
  created_at: string;
  id: number;
};

export type AttributionEventsPageOptions = {
  branch?: string;
  limit: number;
  cursor?: AttributionEventsCursor | null;
};

export type AttributionEventsPage = {
  events: Array<{ id: number; taskId: string | null; lineHashes: string[] }>;
  nextCursor: AttributionEventsCursor | null;
};

/** Keyset cursor for paginated lines_added reads, ordered by (line_hash, line_number, id). */
export type LinesAddedByHashCursor = {
  line_hash: string;
  line_number: number;
  id: number;
};

export type LinesAddedByHashPageOptions = {
  branch?: string;
  limit: number;
  cursor?: LinesAddedByHashCursor | null;
};

export type LinesAddedByHashPage = {
  rows: Array<{ id: number; line_hash: string; line_number: number }>;
  nextCursor: LinesAddedByHashCursor | null;
};

/** Cloudflare Durable Objects SQLite allows at most 100 bound parameters per statement. */
const MAX_SQLITE_PARAMS = 99;
/** One insertion row binds three parameters, so 33 rows stay at 99 parameters. */
const LINE_INSERT_CHUNK_SIZE = Math.floor(MAX_SQLITE_PARAMS / 3);
/** Upper bound for a paginated read, keeping one page's metadata and line lookups small. */
const MAX_PAGE_LIMIT = 200;
/** Default page size for the admin debug listing. */
const DEFAULT_DEBUG_PAGE_LIMIT = 50;
/** Upper bound on line records one paginated debug page returns per direction. */
export const MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION = 500;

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
      this.prototype.getLinesAddedByHashPage,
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

      for (const chunk of chunked(params.lines_added, LINE_INSERT_CHUNK_SIZE)) {
        this.db
          .insert(linesAdded)
          .values(
            chunk.map(line => ({
              attributions_metadata_id: attributionId,
              line_number: line.line_number,
              line_hash: line.line_hash,
            }))
          )
          .run();
      }

      for (const chunk of chunked(params.lines_removed, LINE_INSERT_CHUNK_SIZE)) {
        this.db
          .insert(linesRemoved)
          .values(
            chunk.map(line => ({
              attributions_metadata_id: attributionId,
              line_number: line.line_number,
              line_hash: line.line_hash,
            }))
          )
          .run();
      }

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
    const branchPattern = branch ?? '*';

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
      .where(
        and(
          eq(attributionsMetadata.status, 'accepted'),
          eq(attributionsMetadata.organization_id, target.organization_id),
          eq(attributionsMetadata.project_id, target.project_id),
          eq(attributionsMetadata.file_path, target.file_path),
          sql`${attributionsMetadata.branch} GLOB ${branchPattern}`
        )
      )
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
   * Keyset-paginated variant of getLinesAddedByHash. Rows are ordered by
   * (line_hash, line_number, id) and the caller follows nextCursor until null.
   */
  getLinesAddedByHashPage(
    target: AttributionTarget,
    options: LinesAddedByHashPageOptions
  ): LinesAddedByHashPage {
    const limit = validatePageLimit(options.limit);
    const branchPattern = options.branch ?? '*';
    const cursor = options.cursor ?? null;

    const conditions = [
      eq(attributionsMetadata.status, 'accepted'),
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
      sql`${attributionsMetadata.branch} GLOB ${branchPattern}`,
    ];
    if (cursor) {
      conditions.push(
        sql`(
          ${linesAdded.line_hash} > ${cursor.line_hash}
          OR (
            ${linesAdded.line_hash} = ${cursor.line_hash}
            AND ${linesAdded.line_number} > ${cursor.line_number}
          )
          OR (
            ${linesAdded.line_hash} = ${cursor.line_hash}
            AND ${linesAdded.line_number} = ${cursor.line_number}
            AND ${linesAdded.id} > ${cursor.id}
          )
        )`
      );
    }

    const fetched = this.db
      .select({
        id: linesAdded.id,
        line_hash: linesAdded.line_hash,
        line_number: linesAdded.line_number,
      })
      .from(linesAdded)
      .innerJoin(
        attributionsMetadata,
        eq(linesAdded.attributions_metadata_id, attributionsMetadata.id)
      )
      .where(and(...conditions))
      .orderBy(linesAdded.line_hash, linesAdded.line_number, linesAdded.id)
      .limit(limit + 1)
      .all();

    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last
        ? { line_hash: last.line_hash, line_number: last.line_number, id: last.id }
        : null;

    return { rows, nextCursor };
  }

  /**
   * Events in (created_at, id) order. A target holding more than `MAX_ATTRIBUTION_EVENT_ROWS` joined
   * rows answers with its newest complete events only.
   */
  getAttributionEvents(
    target: AttributionTarget,
    branch?: string
  ): Array<{ id: number; taskId: string | null; lineHashes: string[] }> {
    const branchPattern = branch ?? '*';

    const rows = this.db
      .select({
        id: attributionsMetadata.id,
        task_id: attributionsMetadata.task_id,
        line_hash: linesAdded.line_hash,
      })
      .from(attributionsMetadata)
      .leftJoin(linesAdded, eq(linesAdded.attributions_metadata_id, attributionsMetadata.id))
      .where(
        and(
          eq(attributionsMetadata.status, 'accepted'),
          eq(attributionsMetadata.organization_id, target.organization_id),
          eq(attributionsMetadata.project_id, target.project_id),
          eq(attributionsMetadata.file_path, target.file_path),
          sql`${attributionsMetadata.branch} GLOB ${branchPattern}`
        )
      )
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
   * Keyset-paginated variant of getAttributionEvents. Events are ordered by
   * (created_at, id) and the caller follows nextCursor until null.
   */
  getAttributionEventsPage(
    target: AttributionTarget,
    options: AttributionEventsPageOptions
  ): AttributionEventsPage {
    const limit = validatePageLimit(options.limit);
    const branchPattern = options.branch ?? '*';
    const cursor = options.cursor ?? null;

    const conditions = [
      eq(attributionsMetadata.status, 'accepted'),
      eq(attributionsMetadata.organization_id, target.organization_id),
      eq(attributionsMetadata.project_id, target.project_id),
      eq(attributionsMetadata.file_path, target.file_path),
      sql`${attributionsMetadata.branch} GLOB ${branchPattern}`,
    ];
    if (cursor) {
      conditions.push(
        sql`(
          ${attributionsMetadata.created_at} > ${cursor.created_at}
          OR (
            ${attributionsMetadata.created_at} = ${cursor.created_at}
            AND ${attributionsMetadata.id} > ${cursor.id}
          )
        )`
      );
    }

    const fetched = this.db
      .select({
        id: attributionsMetadata.id,
        task_id: attributionsMetadata.task_id,
        created_at: attributionsMetadata.created_at,
      })
      .from(attributionsMetadata)
      .where(and(...conditions))
      .orderBy(attributionsMetadata.created_at, attributionsMetadata.id)
      .limit(limit + 1)
      .all();

    const hasMore = fetched.length > limit;
    const metadataRows = hasMore ? fetched.slice(0, limit) : fetched;

    const lineHashesByEvent = new Map<number, string[]>();
    for (const ids of chunked(
      metadataRows.map(row => row.id),
      MAX_SQLITE_PARAMS
    )) {
      const lineRows = this.db
        .select({
          attributionId: linesAdded.attributions_metadata_id,
          line_hash: linesAdded.line_hash,
        })
        .from(linesAdded)
        .where(inArray(linesAdded.attributions_metadata_id, ids))
        .orderBy(linesAdded.attributions_metadata_id, linesAdded.line_number, linesAdded.id)
        .all();
      for (const row of lineRows) {
        const hashes = lineHashesByEvent.get(row.attributionId);
        if (hashes) {
          hashes.push(row.line_hash);
        } else {
          lineHashesByEvent.set(row.attributionId, [row.line_hash]);
        }
      }
    }

    const events = metadataRows.map(row => ({
      id: row.id,
      taskId: row.task_id,
      lineHashes: lineHashesByEvent.get(row.id) ?? [],
    }));

    const last = metadataRows[metadataRows.length - 1];
    const nextCursor = hasMore && last ? { created_at: last.created_at, id: last.id } : null;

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
          sql`(
            ${attributionsMetadata.created_at} < ${cursor.created_at}
            OR (
              ${attributionsMetadata.created_at} = ${cursor.created_at}
              AND ${attributionsMetadata.id} < ${cursor.id}
            )
          )`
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

    const linesAddedByAttribution = new Map<number, LinesAddedSelect[]>();
    const linesRemovedByAttribution = new Map<number, LinesRemovedSelect[]>();
    const linesAddedCounts = new Map<number, number>();
    const linesRemovedCounts = new Map<number, number>();
    const metadataIds = metadataRows.map(row => row.id);

    if (limit === null) {
      for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
        const addedRows = this.db
          .select(getTableColumns(linesAdded))
          .from(linesAdded)
          .where(inArray(linesAdded.attributions_metadata_id, ids))
          .orderBy(linesAdded.attributions_metadata_id, linesAdded.line_number)
          .all();
        groupLines(addedRows, linesAddedByAttribution);

        const removedRows = this.db
          .select(getTableColumns(linesRemoved))
          .from(linesRemoved)
          .where(inArray(linesRemoved.attributions_metadata_id, ids))
          .orderBy(linesRemoved.attributions_metadata_id, linesRemoved.line_number)
          .all();
        groupLines(removedRows, linesRemovedByAttribution);
      }
    } else {
      let remainingAdded = MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION;
      let remainingRemoved = MAX_DEBUG_PAGE_LINE_ROWS_PER_DIRECTION;

      for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
        if (remainingAdded > 0) {
          const addedRows = this.db
            .select(getTableColumns(linesAdded))
            .from(linesAdded)
            .where(inArray(linesAdded.attributions_metadata_id, ids))
            .orderBy(
              desc(linesAdded.attributions_metadata_id),
              linesAdded.line_number,
              linesAdded.id
            )
            .limit(remainingAdded)
            .all();
          remainingAdded -= addedRows.length;
          groupLines(addedRows, linesAddedByAttribution);
        }

        if (remainingRemoved > 0) {
          const removedRows = this.db
            .select(getTableColumns(linesRemoved))
            .from(linesRemoved)
            .where(inArray(linesRemoved.attributions_metadata_id, ids))
            .orderBy(
              desc(linesRemoved.attributions_metadata_id),
              linesRemoved.line_number,
              linesRemoved.id
            )
            .limit(remainingRemoved)
            .all();
          remainingRemoved -= removedRows.length;
          groupLines(removedRows, linesRemovedByAttribution);
        }
      }

      // Only when a direction hits the cap can rows be truncated, so the
      // full per-attribution counts are needed only for that direction.
      if (remainingAdded === 0) {
        for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
          const countRows = this.db
            .select({ id: linesAdded.attributions_metadata_id, count: count() })
            .from(linesAdded)
            .where(inArray(linesAdded.attributions_metadata_id, ids))
            .groupBy(linesAdded.attributions_metadata_id)
            .all();
          for (const row of countRows) {
            linesAddedCounts.set(row.id, Number(row.count));
          }
        }
      }

      if (remainingRemoved === 0) {
        for (const ids of chunked(metadataIds, MAX_SQLITE_PARAMS)) {
          const countRows = this.db
            .select({ id: linesRemoved.attributions_metadata_id, count: count() })
            .from(linesRemoved)
            .where(inArray(linesRemoved.attributions_metadata_id, ids))
            .groupBy(linesRemoved.attributions_metadata_id)
            .all();
          for (const row of countRows) {
            linesRemovedCounts.set(row.id, Number(row.count));
          }
        }
      }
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
