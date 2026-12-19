import { DurableObject } from 'cloudflare:workers';
import { retryable } from 'cloudflare:durable-objects';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { eq, and, sql, desc, asc, gt, lt, count, getTableColumns, type SQL } from 'drizzle-orm';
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
import {
  DEFAULT_ADMIN_READ_LIMIT,
  MAX_ADMIN_READ_LIMIT,
  type AttributionsTrackRequestBody,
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
};

/** Keyset pagination parameters for an admin read. */
export type AttributionReadParams = {
  limit?: number;
  cursor?: number;
};

type NormalizedReadParams = {
  limit: number;
  cursor: number | undefined;
};

function normalizeReadParams(params: AttributionReadParams = {}): NormalizedReadParams {
  const requested = params.limit ?? DEFAULT_ADMIN_READ_LIMIT;
  const limit = Math.min(
    Math.max(Number.isFinite(requested) ? Math.trunc(requested) : DEFAULT_ADMIN_READ_LIMIT, 1),
    MAX_ADMIN_READ_LIMIT
  );
  const cursor =
    params.cursor !== undefined && Number.isInteger(params.cursor) && params.cursor > 0
      ? params.cursor
      : undefined;
  return { limit, cursor };
}

function targetConditions(target: AttributionTarget, branch?: string): SQL[] {
  const conditions = [
    eq(attributionsMetadata.organization_id, target.organization_id),
    eq(attributionsMetadata.project_id, target.project_id),
    eq(attributionsMetadata.file_path, target.file_path),
  ];
  if (branch !== undefined) {
    conditions.push(eq(attributionsMetadata.branch, branch));
  }
  return conditions;
}

export type AttributionLinesPage = {
  lines_added: Record<string, number[]>;
  next_cursor: number | null;
  has_more: boolean;
};

export type AttributionEventsPage = {
  events: Array<{ id: number; taskId: string | null; lineHashes: string[] }>;
  next_cursor: number | null;
  has_more: boolean;
};

export type AttributionDebugPage = {
  attributions: AttributionDebugRow[];
  summary: AttributionSummary;
  instance_summary: AttributionSummary;
  next_cursor: number | null;
  has_more: boolean;
};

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

function summarize(counts: SummaryCounts): AttributionSummary {
  return {
    total_attributions: counts.attributions,
    total_lines_added: counts.linesAdded,
    total_lines_removed: counts.linesRemoved,
    by_status: Object.fromEntries(counts.byStatus),
    by_branch: Object.fromEntries(counts.byBranch),
  };
}

type SummaryGroupRow = {
  status: string;
  branch: string;
  attributions: number;
  lines_added: number;
  lines_removed: number;
};

function summarizeGroups(rows: SummaryGroupRow[]): AttributionSummary {
  const counts = emptyCounts();
  for (const row of rows) {
    const attributions = Number(row.attributions);
    counts.attributions += attributions;
    counts.linesAdded += Number(row.lines_added);
    counts.linesRemoved += Number(row.lines_removed);
    counts.byStatus.set(row.status, (counts.byStatus.get(row.status) ?? 0) + attributions);
    counts.byBranch.set(row.branch, (counts.byBranch.get(row.branch) ?? 0) + attributions);
  }
  return summarize(counts);
}

export class AttributionTrackerDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads: they only select rows and write no state, so a replay returns the same answer.
    // Every mutator stays unmarked: a replayed insert or delete would duplicate or destroy rows.
    retryable(
      this.prototype.getLinesAddedByHash,
      this.prototype.getAttributionEvents,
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
    const metadata = this.insertAttributionMetadata(params);
    const attributionId = metadata.id;

    for (const line of params.lines_added) {
      this.insertLinesAdded({
        attributions_metadata_id: attributionId,
        line_number: line.line_number,
        line_hash: line.line_hash,
      });
    }

    for (const line of params.lines_removed) {
      this.insertLinesRemoved({
        attributions_metadata_id: attributionId,
        line_number: line.line_number,
        line_hash: line.line_hash,
      });
    }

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
  getLinesAddedByHash(
    target: AttributionTarget,
    branch?: string,
    params: AttributionReadParams = {}
  ): AttributionLinesPage {
    const { limit, cursor } = normalizeReadParams(params);
    const pageTable = this.db
      .select({ id: attributionsMetadata.id })
      .from(attributionsMetadata)
      .where(
        and(
          ...targetConditions(target, branch),
          eq(attributionsMetadata.status, 'accepted'),
          ...(cursor !== undefined ? [gt(attributionsMetadata.id, cursor)] : [])
        )
      )
      .orderBy(asc(attributionsMetadata.id))
      .limit(limit + 1)
      .as('lines_page');

    const rows = this.db
      .select({
        id: pageTable.id,
        line_hash: linesAdded.line_hash,
        line_number: linesAdded.line_number,
      })
      .from(pageTable)
      .leftJoin(linesAdded, eq(linesAdded.attributions_metadata_id, pageTable.id))
      .orderBy(asc(pageTable.id), asc(linesAdded.line_number))
      .all();

    const lineNumbersByHash = new Map<string, number[]>();
    const seenIds = new Set<number>();
    let lastIncludedId: number | null = null;
    let hasMore = false;

    for (const row of rows) {
      if (!seenIds.has(row.id)) {
        if (seenIds.size === limit) {
          hasMore = true;
          break;
        }
        seenIds.add(row.id);
        lastIncludedId = row.id;
      }
      if (row.line_hash === null || row.line_number === null) {
        continue;
      }
      const lineNumbers = lineNumbersByHash.get(row.line_hash);
      if (lineNumbers) {
        lineNumbers.push(row.line_number);
      } else {
        lineNumbersByHash.set(row.line_hash, [row.line_number]);
      }
    }

    return {
      lines_added: Object.fromEntries(lineNumbersByHash),
      next_cursor: hasMore ? lastIncludedId : null,
      has_more: hasMore,
    };
  }

  getAttributionEvents(
    target: AttributionTarget,
    branch?: string,
    params: AttributionReadParams = {}
  ): AttributionEventsPage {
    const { limit, cursor } = normalizeReadParams(params);
    const pageTable = this.db
      .select({ id: attributionsMetadata.id })
      .from(attributionsMetadata)
      .where(
        and(
          ...targetConditions(target, branch),
          eq(attributionsMetadata.status, 'accepted'),
          ...(cursor !== undefined ? [gt(attributionsMetadata.id, cursor)] : [])
        )
      )
      .orderBy(asc(attributionsMetadata.id))
      .limit(limit + 1)
      .as('events_page');

    const rows = this.db
      .select({
        id: pageTable.id,
        task_id: attributionsMetadata.task_id,
        line_hash: linesAdded.line_hash,
      })
      .from(pageTable)
      .innerJoin(attributionsMetadata, eq(attributionsMetadata.id, pageTable.id))
      .leftJoin(linesAdded, eq(linesAdded.attributions_metadata_id, pageTable.id))
      .orderBy(asc(pageTable.id), asc(linesAdded.line_number))
      .all();

    const events = new Map<number, { id: number; taskId: string | null; lineHashes: string[] }>();
    let lastIncludedId: number | null = null;
    let hasMore = false;

    for (const row of rows) {
      let event = events.get(row.id);
      if (!event) {
        if (events.size === limit) {
          hasMore = true;
          break;
        }
        event = { id: row.id, taskId: row.task_id, lineHashes: [] };
        events.set(row.id, event);
        lastIncludedId = row.id;
      }
      if (row.line_hash !== null) {
        event.lineHashes.push(row.line_hash);
      }
    }

    return {
      events: [...events.values()],
      next_cursor: hasMore ? lastIncludedId : null,
      has_more: hasMore,
    };
  }

  /**
   * The listed attributions belong to `target`, and so does `summary`, so the
   * admin panel's totals describe the rows it shows. `instance_summary` keeps the
   * totals of the whole object, which another target sharing this instance
   * contributes to.
   */
  getDebugData(
    target: AttributionTarget,
    branch?: string,
    params: AttributionReadParams = {}
  ): AttributionDebugPage {
    const { limit, cursor } = normalizeReadParams(params);
    const pageConditions = and(
      ...targetConditions(target, branch),
      ...(cursor !== undefined ? [lt(attributionsMetadata.id, cursor)] : [])
    );

    const metadataRows = this.db
      .select()
      .from(attributionsMetadata)
      .where(pageConditions)
      .orderBy(desc(attributionsMetadata.id))
      .limit(limit + 1)
      .all();

    const hasMore = metadataRows.length > limit;
    const pageRows = hasMore ? metadataRows.slice(0, limit) : metadataRows;
    const nextCursor = hasMore ? (pageRows.at(-1)?.id ?? null) : null;

    const addedCounts = this.db
      .select({
        attribution_id: linesAdded.attributions_metadata_id,
        added_total: count().as('added_total'),
      })
      .from(linesAdded)
      .groupBy(linesAdded.attributions_metadata_id)
      .as('added_counts');
    const removedCounts = this.db
      .select({
        attribution_id: linesRemoved.attributions_metadata_id,
        removed_total: count().as('removed_total'),
      })
      .from(linesRemoved)
      .groupBy(linesRemoved.attributions_metadata_id)
      .as('removed_counts');

    const summaryRowsFor = (whereClause: SQL | undefined) =>
      this.db
        .select({
          status: attributionsMetadata.status,
          branch: attributionsMetadata.branch,
          attributions: count().as('attributions'),
          lines_added: sql<number>`coalesce(sum(${addedCounts.added_total}), 0)`.as('lines_added'),
          lines_removed: sql<number>`coalesce(sum(${removedCounts.removed_total}), 0)`.as(
            'lines_removed'
          ),
        })
        .from(attributionsMetadata)
        .leftJoin(addedCounts, eq(addedCounts.attribution_id, attributionsMetadata.id))
        .leftJoin(removedCounts, eq(removedCounts.attribution_id, attributionsMetadata.id))
        .where(whereClause)
        .groupBy(attributionsMetadata.status, attributionsMetadata.branch)
        .all();

    const summaryRows = summaryRowsFor(and(...targetConditions(target, branch)));
    const instanceRows = summaryRowsFor(undefined);

    const linesAddedByAttribution = new Map<number, LinesAddedSelect[]>();
    const linesRemovedByAttribution = new Map<number, LinesRemovedSelect[]>();

    if (pageRows.length > 0) {
      const pageTable = this.db
        .select({ id: attributionsMetadata.id })
        .from(attributionsMetadata)
        .where(pageConditions)
        .orderBy(desc(attributionsMetadata.id))
        .limit(limit)
        .as('debug_page');

      const pageLinesAdded = this.db
        .select(getTableColumns(linesAdded))
        .from(linesAdded)
        .innerJoin(pageTable, eq(linesAdded.attributions_metadata_id, pageTable.id))
        .orderBy(asc(linesAdded.attributions_metadata_id), asc(linesAdded.line_number))
        .all();
      for (const line of pageLinesAdded) {
        const group = linesAddedByAttribution.get(line.attributions_metadata_id);
        if (group) {
          group.push(line);
        } else {
          linesAddedByAttribution.set(line.attributions_metadata_id, [line]);
        }
      }

      const pageLinesRemoved = this.db
        .select(getTableColumns(linesRemoved))
        .from(linesRemoved)
        .innerJoin(pageTable, eq(linesRemoved.attributions_metadata_id, pageTable.id))
        .orderBy(asc(linesRemoved.attributions_metadata_id), asc(linesRemoved.line_number))
        .all();
      for (const line of pageLinesRemoved) {
        const group = linesRemovedByAttribution.get(line.attributions_metadata_id);
        if (group) {
          group.push(line);
        } else {
          linesRemovedByAttribution.set(line.attributions_metadata_id, [line]);
        }
      }
    }

    const attributions: AttributionDebugRow[] = pageRows.map(metadata => ({
      ...metadata,
      lines_added: linesAddedByAttribution.get(metadata.id) ?? [],
      lines_removed: linesRemovedByAttribution.get(metadata.id) ?? [],
    }));

    return {
      attributions,
      summary: summarizeGroups(summaryRows),
      instance_summary: summarizeGroups(instanceRows),
      next_cursor: nextCursor,
      has_more: hasMore,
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
