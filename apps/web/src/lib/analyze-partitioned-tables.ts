import { sql } from 'drizzle-orm';

import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { getPostgresErrorCode } from '@/lib/db-errors';

/**
 * Autovacuum analyzes partitions but never a partitioned parent, so without this job a parent
 * has no inherited statistics and the planner uses default selectivities for joins and grouping
 * on it. PostgreSQL 15 has no `ANALYZE ONLY`, so analyzing a parent also re-analyzes each of its
 * partitions. ANALYZE samples up to 300 × `default_statistics_target` rows from that many heap
 * pages of each relation, so a partition smaller than that is read whole.
 */

/**
 * `webhook_events_v2` is analyzed on the first weekly run of each month only. Each of its daily
 * partitions (60 days of retention) is currently smaller than the sample, so ANALYZE reads every
 * heap page of the table. Its TOAST is mostly not read: scalar values over 1 kB, such as large
 * payloads, are skipped without detoasting.
 * At full retention that is more pages than `usage_hourly`, while its readers look rows up by key,
 * which partition statistics already estimate. While it runs, the cleanup cron's partition DDL on
 * it waits or times out, and that cron retries every five minutes.
 */
const MONTHLY_TABLES: ReadonlySet<string> = new Set(['webhook_events_v2']);

/** The weekly schedule has exactly one run in the first seven days of each UTC month. */
export function isMonthlyRun(runDate: Date): boolean {
  return runDate.getUTCDate() <= 7;
}

export const DEFAULT_ANALYZE_LIMITS = {
  /**
   * Longest one ANALYZE may run. `usage_hourly`, the heaviest weekly table, samples ~530k pages,
   * about a minute at the throttle below if none is cached. Each table's statement holds back
   * dead-row cleanup across the database while it runs (see `analyzeTable`), so this stays a few
   * times that rather than the whole budget.
   */
  statementTimeoutMs: 300_000,
  /** A table is not started with less than this left before the deadline. */
  minStatementMs: 30_000,
  /**
   * DDL such as partition creation holds conflicting locks; wait behind it this long at most. A
   * plain autovacuum on a partition is cancelled after `deadlock_timeout`, but an anti-wraparound
   * one is not, so its table fails until a later run.
   */
  lockTimeoutMs: 30_000,
  /**
   * Cost-based throttle, five times slower than one autovacuum worker here (2 ms per 200): at most
   * ~10k uncached page reads a second, ~80 MB/s.
   */
  costDelayMs: 10,
  costLimit: 200,
};

export type AnalyzeLimits = typeof DEFAULT_ANALYZE_LIMITS;

/**
 * A function killed mid-ANALYZE may leave its transaction open once the statement ends; this
 * releases the connection and the table locks soon after.
 */
const IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;

export type PartitionedTable = {
  /** Unquoted table name in the `public` schema. */
  name: string;
  /** `public.<name>`, quoted by PostgreSQL's `format('%I.%I')`, safe to splice into SQL. */
  qualifiedName: string;
  partitionCount: number;
  /** Heap pages ANALYZE samples: each leaf partition's sample plus the parent's own. */
  estimatedPages: number;
  /** Whether the current role owns the table, which ANALYZE requires. */
  owned: boolean;
};

/**
 * Top-level partitioned tables in `public`, cheapest first. Other schemas belong to the platform,
 * such as Supabase's `realtime.messages`. A sub-partitioned child is analyzed with its root.
 */
export async function listPartitionedTables(db: DrizzleDatabase): Promise<PartitionedTable[]> {
  const { rows } = await db.execute<{
    name: string;
    qualified_name: string;
    partition_count: number;
    estimated_pages: number;
    owned: boolean;
  }>(sql`
    WITH RECURSIVE settings AS (
      SELECT 300 * current_setting('default_statistics_target')::int AS sample_pages
    ),
    parents AS (
      SELECT
        c.oid,
        c.relname,
        format('%I.%I', n.nspname, c.relname) AS qualified_name,
        pg_has_role(c.relowner, 'USAGE') AS owned
      FROM pg_partitioned_table pt
      JOIN pg_class c ON c.oid = pt.partrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND NOT c.relispartition
    ),
    -- Catalog reads only: pg_partition_tree and pg_relation_size lock each partition, so they
    -- would wait behind DDL on any of them. (Auto)vacuum and ANALYZE keep relpages current.
    tree AS (
      SELECT parents.oid AS parent, parents.oid AS relid FROM parents
      UNION ALL
      SELECT tree.parent, i.inhrelid FROM tree JOIN pg_inherits i ON i.inhparent = tree.relid
    ),
    leaves AS (
      SELECT tree.parent, greatest(c.relpages, 0) AS pages
      FROM tree
      JOIN pg_class c ON c.oid = tree.relid
      WHERE c.relkind <> 'p'
    )
    SELECT
      parents.relname AS name,
      parents.qualified_name,
      count(leaves.pages)::int AS partition_count,
      (
        COALESCE(sum(least(leaves.pages, settings.sample_pages)), 0)
        + least(COALESCE(sum(leaves.pages), 0), settings.sample_pages)
      )::int AS estimated_pages,
      parents.owned
    FROM parents
    CROSS JOIN settings
    LEFT JOIN leaves ON leaves.parent = parents.oid
    GROUP BY parents.relname, parents.qualified_name, parents.owned, settings.sample_pages
    ORDER BY estimated_pages, parents.relname
  `);
  return rows.map(row => ({
    name: row.name,
    qualifiedName: row.qualified_name,
    partitionCount: row.partition_count,
    estimatedPages: row.estimated_pages,
    owned: row.owned,
  }));
}

type TableFields = { table: string; partitionCount: number; estimatedPages: number };

export type PartitionedTableResult = TableFields &
  (
    | { outcome: 'analyzed'; durationMs: number; statementTimeoutMs: number }
    | {
        outcome: 'failed';
        durationMs: number;
        statementTimeoutMs: number;
        /** SQLSTATE: `57014` is the statement timeout, `55P03` the lock timeout. */
        code: string | null;
        error: string;
      }
    | { outcome: 'skipped'; reason: 'not_monthly_run' | 'over_budget' | 'not_owner' }
  );

export type AnalyzePartitionedTablesSummary = {
  tables: PartitionedTableResult[];
  durationMs: number;
};

function errorMessage(error: unknown): string {
  // Drizzle wraps the driver error, whose message is the PostgreSQL one.
  if (error instanceof Error && error.cause instanceof Error) return error.cause.message;
  return error instanceof Error ? error.message : String(error);
}

/**
 * The statement and its settings share one transaction: the app reaches the primary through a
 * transaction-mode pooler, which may send a session-level `SET` and the next statement to
 * different server connections, and would leave the setting on a connection other clients reuse.
 * `SET LOCAL` ends with the transaction. ANALYZE may run in a transaction block, but then analyzes
 * the parent and every partition in that one transaction: it keeps one snapshot, which holds back
 * dead-row cleanup across the database, and its SHARE UPDATE EXCLUSIVE locks on all of them until
 * commit. Those locks do not block reads or writes, only DDL and (auto)vacuum on the same tables.
 */
async function analyzeTable(
  db: DrizzleDatabase,
  qualifiedName: string,
  limits: AnalyzeLimits,
  /** Read once the transaction has started, so connection waits count against the deadline. */
  statementTimeout: () => number
): Promise<void> {
  await db.transaction(async tx => {
    const statementTimeoutMs = statementTimeout();
    await tx.execute(
      sql.raw(
        [
          `SET LOCAL statement_timeout = ${statementTimeoutMs}`,
          `SET LOCAL lock_timeout = ${limits.lockTimeoutMs}`,
          `SET LOCAL idle_in_transaction_session_timeout = ${IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
          `SET LOCAL vacuum_cost_delay = ${limits.costDelayMs}`,
          `SET LOCAL vacuum_cost_limit = ${limits.costLimit}`,
        ].join('; ')
      )
    );
    await tx.execute(sql.raw(`ANALYZE ${qualifiedName}`));
  });
}

/**
 * Analyzes every partitioned table in `public`, one statement per table, cheapest first. No
 * statement runs past `deadline`: each gets the time left as its statement timeout, capped by
 * `statementTimeoutMs`, and once less than `minStatementMs` is left the remaining tables are
 * skipped. A failed table does not stop the others. A table the role does not own is reported
 * instead of run, because ANALYZE skips it with only a warning.
 */
export async function analyzePartitionedTables({
  db,
  deadline,
  runDate,
  limits = DEFAULT_ANALYZE_LIMITS,
  clock = Date.now,
}: {
  db: DrizzleDatabase;
  deadline: number;
  /** Decides whether the monthly tables are due. */
  runDate: Date;
  limits?: AnalyzeLimits;
  clock?: () => number;
}): Promise<AnalyzePartitionedTablesSummary> {
  const runStartedAt = clock();
  const monthlyRun = isMonthlyRun(runDate);
  const results: PartitionedTableResult[] = [];
  let overBudget = false;

  for (const table of await listPartitionedTables(db)) {
    const fields = {
      table: table.name,
      partitionCount: table.partitionCount,
      estimatedPages: table.estimatedPages,
    };
    if (MONTHLY_TABLES.has(table.name) && !monthlyRun) {
      results.push({ ...fields, outcome: 'skipped', reason: 'not_monthly_run' });
      continue;
    }
    if (!table.owned) {
      results.push({ ...fields, outcome: 'skipped', reason: 'not_owner' });
      continue;
    }
    if (overBudget) {
      results.push({ ...fields, outcome: 'skipped', reason: 'over_budget' });
      continue;
    }
    const startedAt = clock();
    const remainingMs = deadline - startedAt;
    if (remainingMs < limits.minStatementMs) {
      overBudget = true;
      results.push({ ...fields, outcome: 'skipped', reason: 'over_budget' });
      continue;
    }
    let statementTimeoutMs = Math.min(limits.statementTimeoutMs, remainingMs);
    try {
      await analyzeTable(db, table.qualifiedName, limits, () => {
        // At least 1 ms: a statement_timeout of 0 would disable it.
        statementTimeoutMs = Math.max(1, Math.min(limits.statementTimeoutMs, deadline - clock()));
        return statementTimeoutMs;
      });
      results.push({
        ...fields,
        outcome: 'analyzed',
        durationMs: clock() - startedAt,
        statementTimeoutMs,
      });
    } catch (error) {
      results.push({
        ...fields,
        outcome: 'failed',
        durationMs: clock() - startedAt,
        statementTimeoutMs,
        code: getPostgresErrorCode(error),
        error: errorMessage(error),
      });
    }
  }

  return { tables: results, durationMs: clock() - runStartedAt };
}
