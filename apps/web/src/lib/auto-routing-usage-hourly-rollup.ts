import { and, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

import {
  auto_model,
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { autoRoutingUsageHourRetryRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import {
  errorExceptInTest,
  logExceptInTest,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import {
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { ROUTING_OUTCOME_CODES } from '@kilocode/usage-contracts';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import type { UsageCoverage } from '@/lib/usage-analytics/coverage';
import { resolveLookupIds } from '@kilocode/db/lookup-ids';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import {
  isAutoRoutingUsageCohort,
  isAutoRoutingUsageRollupRow,
} from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  eligibleUsageHourlyHours,
  HOUR_BUDGET_MS,
  MIN_HOUR_START_BUDGET_MS,
  SLICE_MS,
  SLICE_WORK_MEM,
  USAGE_HOURLY_START,
} from '@/lib/usage-hourly-rollup';

const HOUR_MS = 60 * 60 * 1000;
/** The longest explicit backfill range. */
export const MAX_BACKFILL_DAYS = 30;
const MAX_BACKFILL_HOURS = MAX_BACKFILL_DAYS * 24;
const UTC_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00(?:\.000)?(?:Z|\+00:00)$/;
const INSERT_BATCH_SIZE = 1_000;
const STATEMENT_TIMEOUT_MS = 60_000;

const ROUTING_DIMENSIONS = [
  'user_numeric_id',
  'organization_numeric_id',
  'model',
  'requested_model',
  'auto_model_id',
  'provider',
  'inference_provider',
  'feature_id',
  'mode_id',
  'project',
  'task_type',
  'subtask_type',
] as const;

const COUNT_MEASURES = [
  'request_count',
  'error_count',
  'cancelled_count',
  'latency_count',
  'generation_time_count',
] as const;

const BIGINT_MEASURES = [
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'latency_ms_sum',
  'generation_time_ms_sum',
] as const;

// Routing-only measures. General usage has no counterpart, so the parity check skips them.
const ROUTING_COUNT_MEASURES = [...COUNT_MEASURES, 'auto_answer_count'] as const;
const ROUTING_BIGINT_MEASURES = [...BIGINT_MEASURES, 'auto_answer_cost_microdollars'] as const;
type BigintMeasure = (typeof ROUTING_BIGINT_MEASURES)[number];

/**
 * Recorded on each hour the writer completes. Increase it whenever a rebuild
 * changes what a stored measure means, so readers can tell older hours apart.
 */
export const AUTO_ROUTING_USAGE_BUILD_VERSION = 2;

/**
 * The oldest build version whose hours carry the Auto answer count and cost.
 * Savings reads use hours at or above it, so a later, unrelated version
 * increase does not discard their history.
 */
export const AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION = 2;

/** Savings history never starts before this hour, whatever routing coverage exists. */
export const AUTO_ROUTING_SAVINGS_START = '2026-12-04T00:00:00.000Z';

/**
 * Where savings reads start: the later of the savings cutoff and the start of
 * routing coverage from `getAutoRoutingUsageCoverage()`. Null when coverage is
 * missing or ends by the cutoff.
 */
export function autoRoutingSavingsStart(coverage: UsageCoverage | null): string | null {
  if (!coverage || Date.parse(coverage.endDate) <= Date.parse(AUTO_ROUTING_SAVINGS_START)) {
    return null;
  }
  return Date.parse(coverage.startDate) > Date.parse(AUTO_ROUTING_SAVINGS_START)
    ? coverage.startDate
    : AUTO_ROUTING_SAVINGS_START;
}

// Aliases whose confirmed answers count toward savings. Org Auto qualifies only when it routed
// through a built-in tier, which records an `auto` outcome. Custom pools never qualify.
const SAVINGS_AUTO_MODELS = [
  KILO_AUTO_EFFICIENT_MODEL.id,
  KILO_AUTO_FRONTIER_MODEL.id,
  KILO_AUTO_BALANCED_MODEL.id,
  ORG_AUTO_MODEL.id,
];

// A confirmed Auto answer with a positive cost billed to the caller, over request source rows
// `r`. A failed call still counts once it produced output.
export const IS_AUTO_ANSWER = sql`(
  NOT r.is_classifier
  AND r.routing_outcome = ${ROUTING_OUTCOME_CODES.auto}
  AND r.auto_model_id IN (
    SELECT auto_model_id FROM ${auto_model}
    WHERE auto_model = ANY(${sql.param(SAVINGS_AUTO_MODELS)}::text[])
  )
  AND NOT r.is_user_byok
  AND NOT r.is_free
  AND r.cost_microdollars > 0
  AND NOT (r.has_error AND r.output_tokens = 0)
)`;

type SliceAggregate = Omit<
  typeof auto_routing_usage_hourly.$inferInsert,
  | BigintMeasure
  | 'auto_answer_count'
  | 'hour'
  | 'model_id'
  | 'requested_model_id'
  | 'provider_id'
  | 'inference_provider_id'
  | 'project_id'
> & {
  model: string | null;
  requested_model: string | null;
  provider: string | null;
  inference_provider: string | null;
  project: string | null;
  auto_answer_count: number;
} & Record<BigintMeasure, string>;

type Aggregate = Omit<SliceAggregate, BigintMeasure> & Record<BigintMeasure, bigint>;

export function aggregateRoutingSlice(
  start: string,
  end: string,
  metadataWindow: { start: string; end: string }
) {
  return sql`
    WITH requests AS (
      SELECT source.*
      FROM (${usageHourlyRequestSource(start, end, metadataWindow)}) AS source
      WHERE ${isAutoRoutingUsageCohort(sql`source.auto_model_id`, sql`source.is_classifier`)}
    ), slice AS (
      SELECT
        r.kilo_user_id,
        r.organization_id,
        r.model,
        r.requested_model,
        r.auto_model_id,
        r.provider,
        r.inference_provider,
        r.feature_id,
        r.mode_id,
        r.project,
        r.task_type,
        r.subtask_type,
        COUNT(*)::integer AS request_count,
        COALESCE(SUM(r.input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(r.output_tokens), 0)::bigint AS output_tokens,
        COALESCE(SUM(r.cache_write_tokens), 0)::bigint AS cache_write_tokens,
        COALESCE(SUM(r.cache_hit_tokens), 0)::bigint AS cache_hit_tokens,
        SUM(r.cost_microdollars)::bigint AS cost_microdollars,
        COALESCE(SUM(r.market_cost), 0)::bigint AS market_cost_microdollars,
        (COUNT(*) FILTER (WHERE r.has_error))::integer AS error_count,
        (COUNT(*) FILTER (WHERE r.cancelled))::integer AS cancelled_count,
        COALESCE(SUM(round(r.latency)::bigint), 0)::bigint AS latency_ms_sum,
        COUNT(r.latency)::integer AS latency_count,
        COALESCE(SUM(round(r.generation_time)::bigint), 0)::bigint AS generation_time_ms_sum,
        COUNT(r.generation_time)::integer AS generation_time_count,
        (COUNT(*) FILTER (WHERE ${IS_AUTO_ANSWER}))::integer AS auto_answer_count,
        COALESCE(SUM(r.cost_microdollars) FILTER (WHERE ${IS_AUTO_ANSWER}), 0)::bigint
          AS auto_answer_cost_microdollars
      FROM requests r
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
    )
    SELECT
      u.user_numeric_id,
      o.organization_numeric_id,
      slice.model,
      slice.requested_model,
      slice.auto_model_id,
      slice.provider,
      slice.inference_provider,
      slice.feature_id,
      slice.mode_id,
      slice.project,
      slice.task_type,
      slice.subtask_type,
      SUM(slice.request_count)::integer AS request_count,
      SUM(slice.input_tokens)::bigint AS input_tokens,
      SUM(slice.output_tokens)::bigint AS output_tokens,
      SUM(slice.cache_write_tokens)::bigint AS cache_write_tokens,
      SUM(slice.cache_hit_tokens)::bigint AS cache_hit_tokens,
      SUM(slice.cost_microdollars)::bigint AS cost_microdollars,
      SUM(slice.market_cost_microdollars)::bigint AS market_cost_microdollars,
      SUM(slice.error_count)::integer AS error_count,
      SUM(slice.cancelled_count)::integer AS cancelled_count,
      SUM(slice.latency_ms_sum)::bigint AS latency_ms_sum,
      SUM(slice.latency_count)::integer AS latency_count,
      SUM(slice.generation_time_ms_sum)::bigint AS generation_time_ms_sum,
      SUM(slice.generation_time_count)::integer AS generation_time_count,
      SUM(slice.auto_answer_count)::integer AS auto_answer_count,
      SUM(slice.auto_answer_cost_microdollars)::bigint AS auto_answer_cost_microdollars
    FROM slice
    LEFT JOIN kilocode_users u ON u.id = slice.kilo_user_id
    LEFT JOIN organizations o ON o.id = slice.organization_id
    WHERE (slice.organization_id IS NULL OR o.organization_numeric_id IS NOT NULL)
      AND NOT ${isSalesDemoSettings(sql`o.settings`)}
    GROUP BY ${sql.raw(ROUTING_DIMENSIONS.map((_, index) => String(index + 1)).join(', '))}
  `;
}

function mergeRoutingSlice(hour: Map<string, Aggregate>, slice: SliceAggregate[]) {
  for (const row of slice) {
    const key = JSON.stringify(ROUTING_DIMENSIONS.map(dimension => row[dimension]));
    const existing = hour.get(key);
    if (existing) {
      for (const measure of ROUTING_COUNT_MEASURES) existing[measure] += row[measure];
      for (const measure of ROUTING_BIGINT_MEASURES) existing[measure] += BigInt(row[measure]);
      continue;
    }
    const bigintMeasures = Object.fromEntries(
      ROUTING_BIGINT_MEASURES.map(measure => [measure, BigInt(row[measure])])
    ) as Record<BigintMeasure, bigint>;
    hour.set(key, { ...row, ...bigintMeasures });
  }
}

function routingBigintValues(row: Record<BigintMeasure, bigint>) {
  return Object.fromEntries(
    ROUTING_BIGINT_MEASURES.map(name => [name, sql`${row[name].toString()}::bigint`])
  ) as Record<BigintMeasure, SQL>;
}

class RoutingHourDeadline extends Error {}

type Transaction = Parameters<Parameters<DrizzleDatabase['transaction']>[0]>[0];

// The shared reporting grain covers every grouped reader's scope and filter.
// Compare sums at this grain, ignoring routing-only dimensions and free/BYOK.
const GENERAL_DIMENSIONS = [
  'user_numeric_id',
  'organization_numeric_id',
  'model_id',
  'requested_model_id',
  'auto_model_id',
  'provider_id',
  'inference_provider_id',
  'feature_id',
  'mode_id',
  'project_id',
] as const;

function recordRoutingHour(tx: Transaction, hour: string, rows: number) {
  const dimensions = sql.join(
    GENERAL_DIMENSIONS.map(name => sql.identifier(name)),
    sql`, `
  );
  const measures = sql.join(
    [...COUNT_MEASURES, ...BIGINT_MEASURES].map(name => sql`sum(${sql.identifier(name)})`),
    sql`, `
  );
  // Read the general rows and their version in one snapshot. A general
  // rebuild can commit independently, but readers then reject this version.
  return tx.execute<{ compatible: boolean; compared: boolean }>(sql`
    WITH general_hour AS MATERIALIZED (
      SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour}::timestamptz
    ), stamp AS (
      SELECT clock_timestamp() AS built_at,
        (SELECT built_at FROM general_hour) AS general_usage_built_at,
        CASE WHEN EXISTS (SELECT 1 FROM general_hour) THEN (
          WITH general AS MATERIALIZED (
            SELECT ${dimensions}, ${measures}
            FROM ${usage_hourly}
            WHERE hour = ${hour}::timestamptz
              AND ${isAutoRoutingUsageRollupRow(sql`auto_model_id`, sql`model_id`)}
            GROUP BY ${dimensions}
          ), routing AS MATERIALIZED (
            SELECT ${dimensions}, ${measures}
            FROM ${auto_routing_usage_hourly}
            WHERE hour = ${hour}::timestamptz
            GROUP BY ${dimensions}
          )
          SELECT NOT EXISTS (SELECT * FROM general EXCEPT ALL SELECT * FROM routing)
            AND NOT EXISTS (SELECT * FROM routing EXCEPT ALL SELECT * FROM general)
        ) ELSE false END AS general_usage_matches
    )
    INSERT INTO ${auto_routing_usage_hourly_hours}
      (hour, rows, built_at, general_usage_built_at, general_usage_matches, build_version)
    SELECT ${hour}::timestamptz, ${rows}::integer, built_at, general_usage_built_at,
      general_usage_matches, ${AUTO_ROUTING_USAGE_BUILD_VERSION}::integer FROM stamp
    ON CONFLICT (hour) DO UPDATE SET
      rows = excluded.rows,
      built_at = excluded.built_at,
      general_usage_built_at = excluded.general_usage_built_at,
      general_usage_matches = excluded.general_usage_matches,
      build_version = excluded.build_version
    RETURNING general_usage_matches AS compatible,
      general_usage_built_at IS NOT NULL AS compared
  `);
}

async function setRoutingStatementBudget(tx: Transaction, deadline: number) {
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0) throw new RoutingHourDeadline('Routing usage hour exceeded its budget');
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${String(Math.min(remaining, STATEMENT_TIMEOUT_MS))}, true)`
  );
}

export function parseRoutingHour(value: string): number {
  const ms = Date.parse(value);
  if (
    !UTC_HOUR_PATTERN.test(value) ||
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)
  ) {
    throw new Error('Routing usage requires an explicit, valid UTC hour');
  }
  return ms;
}

/** Replace a UTC hour and its completion marker together, including empty hours. */
export async function rebuildAutoRoutingUsageHour(
  hour: string,
  options: { db: DrizzleDatabase; deadline?: number }
): Promise<number> {
  return (await writeAutoRoutingUsageHour(hour, options)).rows;
}

async function writeAutoRoutingUsageHour(
  hour: string,
  { db, deadline = Date.now() + HOUR_BUDGET_MS }: { db: DrizzleDatabase; deadline?: number }
) {
  const hourMs = parseRoutingHour(hour);
  const start = new Date(hourMs).toISOString();
  const endMs = hourMs + HOUR_MS;
  // Preserve the original full-hour metadata join for legacy timestamps that
  // straddle a slice boundary. The usage row alone determines its slice.
  const metadataWindow = { start, end: new Date(endMs).toISOString() };
  return db.transaction(async tx => {
    const checkBudget = () => setRoutingStatementBudget(tx, deadline);
    await tx.execute(sql`SELECT set_config('work_mem', ${SLICE_WORK_MEM}, true)`);
    const grouped = new Map<string, Aggregate>();
    for (let sliceMs = hourMs; sliceMs < endMs; sliceMs += SLICE_MS) {
      await checkBudget();
      const slice = await tx.execute<SliceAggregate>(
        aggregateRoutingSlice(
          new Date(sliceMs).toISOString(),
          new Date(sliceMs + SLICE_MS).toISOString(),
          metadataWindow
        )
      );
      mergeRoutingSlice(grouped, slice.rows);
    }
    const rows = [...grouped.values()];
    // The existing dictionaries give routing reports the same filter IDs as other usage reports.
    const models = await resolveLookupIds(
      tx,
      'usage_model',
      rows.flatMap(row => [row.model, row.requested_model]),
      checkBudget
    );
    const providers = await resolveLookupIds(
      tx,
      'usage_provider',
      rows.flatMap(row => [row.provider, row.inference_provider]),
      checkBudget
    );
    const projects = await resolveLookupIds(
      tx,
      'usage_project',
      rows.map(row => row.project),
      checkBudget
    );
    await checkBudget();
    // Serializes concurrent rebuilds of the same hour, so an overlapping run
    // replaces the first run's committed rows and marker instead of
    // duplicating them. The key is the hour number since the epoch.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('auto_routing_usage_hourly'), (extract(epoch FROM ${start}::timestamptz) / 3600)::int)`
    );
    await tx.delete(auto_routing_usage_hourly).where(eq(auto_routing_usage_hourly.hour, start));
    for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
      await checkBudget();
      await tx.insert(auto_routing_usage_hourly).values(
        rows
          .slice(offset, offset + INSERT_BATCH_SIZE)
          .map(({ model, requested_model, provider, inference_provider, project, ...row }) => ({
            ...row,
            // PostgreSQL returns bigint aggregates as strings. Pass them through
            // as parameters to preserve every digit at the database boundary.
            ...routingBigintValues(row),
            hour: start,
            model_id: model === null ? null : models.get(model),
            requested_model_id: requested_model === null ? null : models.get(requested_model),
            provider_id: provider === null ? null : providers.get(provider),
            inference_provider_id:
              inference_provider === null ? null : providers.get(inference_provider),
            project_id: project === null ? null : projects.get(project),
          }))
      );
    }
    await checkBudget();
    const {
      rows: [marker],
    } = await recordRoutingHour(tx, start, rows.length);
    const taskCoverage = marker.compatible
      ? 'compatible'
      : marker.compared
        ? 'mismatch'
        : 'no_general_build';
    return { rows: rows.length, taskCoverage };
  });
}

function isTimedOut(error: unknown): boolean {
  if (error instanceof RoutingHourDeadline) return true;
  // Drizzle wraps SQL errors with the statement and its parameters. Inspect only the code.
  let current = error;
  while (current instanceof Error) {
    if ('code' in current && current.code === '57014') return true;
    current = current.cause;
  }
  return false;
}

// Routing has its own build and verification schedule. Keep its retry-window
// allowance independent of how early the general usage rollup can be repaired.
export function settledRoutingEnd(now: Date): number {
  return Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - 3 * HOUR_MS;
}

type RoutingHourInventory = {
  /** Hours to build, newest first. */
  pending: string[];
  /** Hours without a completion marker, newest first. */
  missing: string[];
  /** Hours selected only because their marker predates the savings measures, newest first. */
  stale: string[];
  withoutTaskCoverage: Set<string>;
};

/**
 * The settled hours in [start, end) that need a build: those without a marker or compared
 * with a general build that has since been replaced. `includeStale` also selects hours whose
 * marker is below the savings build version, and `retryUnmatched` hours whose last comparison
 * disagreed.
 */
async function inventoryRoutingHours({
  db,
  now,
  start,
  end,
  deadline,
  includeStale,
  retryUnmatched,
}: {
  db: DrizzleDatabase;
  now: Date;
  start: number;
  end: number;
  deadline: number;
  includeStale: boolean;
  retryUnmatched: boolean;
}): Promise<RoutingHourInventory> {
  const hours = eligibleUsageHourlyHours(now).filter(hour => {
    const ms = Date.parse(hour);
    return start <= ms && ms < end;
  });
  const recorded = await db.transaction(async tx => {
    await setRoutingStatementBudget(tx, deadline);
    return tx
      .select({
        hour: auto_routing_usage_hourly_hours.hour,
        buildVersion: auto_routing_usage_hourly_hours.build_version,
        hasGeneralBuild: sql<boolean>`${usage_hourly_hours.hour} IS NOT NULL`,
        compared: sql<boolean>`(${auto_routing_usage_hourly_hours.general_usage_built_at} = ${usage_hourly_hours.built_at}) IS TRUE`,
        matches: auto_routing_usage_hourly_hours.general_usage_matches,
      })
      .from(auto_routing_usage_hourly_hours)
      .leftJoin(
        usage_hourly_hours,
        eq(usage_hourly_hours.hour, auto_routing_usage_hourly_hours.hour)
      )
      .where(
        and(
          gte(auto_routing_usage_hourly_hours.hour, new Date(start).toISOString()),
          lt(auto_routing_usage_hourly_hours.hour, new Date(end).toISOString())
        )
      );
  });
  const states = new Map<number, 'complete' | 'stale' | 'outdated'>();
  const withoutTaskCoverage = new Set<string>();
  for (const row of recorded) {
    const hour = new Date(row.hour).toISOString();
    if (!(row.compared && row.matches)) withoutTaskCoverage.add(hour);
    const current = !row.hasGeneralBuild || (row.compared && (row.matches || !retryUnmatched));
    states.set(
      Date.parse(hour),
      !current
        ? 'outdated'
        : includeStale && row.buildVersion < AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION
          ? 'stale'
          : 'complete'
    );
  }
  const state = (hour: string) => states.get(Date.parse(hour));
  return {
    pending: hours.filter(hour => state(hour) !== 'complete'),
    missing: hours.filter(hour => state(hour) === undefined),
    stale: hours.filter(hour => state(hour) === 'stale'),
    withoutTaskCoverage,
  };
}

export type RoutingUsageMismatch = {
  hour: string;
  /** Routing minus comparable general Usage, or null when the comparison could not be read. */
  requestCountDifference: number | null;
  costMicrodollarsDifference: number | null;
};

// Diagnostic only, read after the hour has committed, so a failure here never undoes a build.
async function generalUsageDifference(
  db: DrizzleDatabase,
  hour: string,
  deadline: number
): Promise<RoutingUsageMismatch> {
  const scoped = isAutoRoutingUsageRollupRow(sql`auto_model_id`, sql`model_id`);
  try {
    const {
      rows: [row],
    } = await db.transaction(async tx => {
      await setRoutingStatementBudget(tx, deadline);
      return tx.execute<{ request_count: string; cost_microdollars: string }>(sql`
        WITH routing AS (
          SELECT COALESCE(sum(request_count), 0) AS request_count,
            COALESCE(sum(cost_microdollars), 0) AS cost_microdollars
          FROM ${auto_routing_usage_hourly} WHERE hour = ${hour}::timestamptz
        ), general AS (
          SELECT COALESCE(sum(request_count), 0) AS request_count,
            COALESCE(sum(cost_microdollars), 0) AS cost_microdollars
          FROM ${usage_hourly} WHERE hour = ${hour}::timestamptz AND ${scoped}
        )
        SELECT (routing.request_count - general.request_count)::text AS request_count,
          (routing.cost_microdollars - general.cost_microdollars)::text AS cost_microdollars
        FROM routing, general
      `);
    });
    return {
      hour,
      requestCountDifference: Number(row.request_count),
      costMicrodollarsDifference: Number(row.cost_microdollars),
    };
  } catch {
    return { hour, requestCountDifference: null, costMicrodollarsDifference: null };
  }
}

/** Builds `hours` in order until one would start without its minimum budget. */
async function buildRoutingHours(
  db: DrizzleDatabase,
  hours: string[],
  deadline: number,
  withoutTaskCoverage: Set<string>,
  { readDifferences }: { readDifferences: boolean }
) {
  const built: string[] = [];
  const failed: string[] = [];
  const overBudget: string[] = [];
  /** When each failed or timed-out hour gave up, by `Date.now()`. */
  const failedAt = new Map<string, number>();
  const mismatches: RoutingUsageMismatch[] = [];
  let attempted = 0;
  for (const hour of hours) {
    if (deadline - Date.now() < MIN_HOUR_START_BUDGET_MS) break;
    attempted++;
    const startedAt = Date.now();
    let written: Awaited<ReturnType<typeof writeAutoRoutingUsageHour>>;
    try {
      written = await writeAutoRoutingUsageHour(hour, {
        db,
        deadline: Math.min(deadline, startedAt + HOUR_BUDGET_MS),
      });
    } catch (error) {
      const timedOut = isTimedOut(error);
      (timedOut ? overBudget : failed).push(hour);
      failedAt.set(hour, Date.now());
      errorExceptInTest(
        JSON.stringify({
          type: 'routing_usage_rollup_hour_failed',
          hour,
          timedOut,
          durationMs: Date.now() - startedAt,
        })
      );
      continue;
    }
    const { rows, taskCoverage } = written;
    built.push(hour);
    if (taskCoverage === 'compatible') withoutTaskCoverage.delete(hour);
    else withoutTaskCoverage.add(hour);
    const durationMs = Date.now() - startedAt;
    const mismatch =
      readDifferences && taskCoverage === 'mismatch'
        ? await generalUsageDifference(db, hour, deadline)
        : null;
    if (mismatch) mismatches.push(mismatch);
    // The hour has committed; a logging failure must not abort the run or skip retry bookkeeping.
    try {
      logExceptInTest(
        JSON.stringify({
          type: 'routing_usage_rollup_hour',
          hour,
          rows,
          taskCoverage,
          durationMs,
          ...(mismatch && {
            requestCountDifference: mismatch.requestCountDifference,
            costMicrodollarsDifference: mismatch.costMicrodollarsDifference,
          }),
        })
      );
    } catch {
      // Diagnostic only.
    }
  }
  return { built, failed, overBudget, failedAt, mismatches, attempted };
}

/** Builds an explicit backfill range of at most 30 days, newest hour first. */
export async function buildAutoRoutingUsageHours({
  db,
  now,
  deadline,
  window,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
  window: { start: string; end: string; retryUnmatched?: boolean };
}) {
  const latestEnd = settledRoutingEnd(now);
  const start = parseRoutingHour(window.start);
  const end = parseRoutingHour(window.end);
  if (
    start < Date.parse(USAGE_HOURLY_START) ||
    end > latestEnd ||
    end <= start ||
    end - start > MAX_BACKFILL_HOURS * HOUR_MS
  ) {
    throw new Error(
      'Routing usage backfill requires a range of at most 30 days of settled UTC hours'
    );
  }
  const inventory = await inventoryRoutingHours({
    db,
    now,
    start,
    end,
    deadline,
    includeStale: false,
    retryUnmatched: window.retryUnmatched ?? false,
  });
  const { built, failed, overBudget, attempted } = await buildRoutingHours(
    db,
    inventory.pending,
    deadline,
    inventory.withoutTaskCoverage,
    { readDifferences: false }
  );
  const remaining = inventory.pending.slice(attempted);
  return {
    built,
    failed,
    overBudget,
    remaining,
    resumeEnd:
      remaining.length > 0 ? new Date(Date.parse(remaining[0]) + HOUR_MS).toISOString() : null,
    withoutTaskCoverage: [...inventory.withoutTaskCoverage].sort(),
  };
}

/** Routing capture began on this hour, so scheduled builds never look earlier. */
export const AUTO_ROUTING_USAGE_CAPTURE_START = '2026-12-03T00:00:00.000Z';
/** How far back scheduled builds look for missing or stale hours. */
export const SCHEDULED_HISTORY_HOURS = 90 * 24;
/** The most hours one scheduled run builds. */
export const MAX_SCHEDULED_HOURS = 4;
export const RETRY_BASE_DELAY_MS = 30 * 60 * 1000;
export const RETRY_MAX_DELAY_MS = 24 * HOUR_MS;
// A failure streak is forgotten this long after its retry fell due without another failure.
export const RETRY_MEMORY_MS = 24 * HOUR_MS;
const RETRY_READ_BATCH = 50;
// The run line lists at most this many coverage gaps and deferred hours; counts give the totals.
const MAX_LOGGED_ENTRIES = 20;

const retryStateSchema = z.object({
  failures: z.number().int().positive(),
  retryAt: z.number(),
});
type RetryState = z.infer<typeof retryStateSchema>;

function parseRetryState(value: unknown): RetryState | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = retryStateSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 30 minutes after the first failure, doubling with each further failure up to 24 hours. */
export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** (failures - 1), RETRY_MAX_DELAY_MS);
}

// Retry state is advisory: on any Redis error the run logs it and continues without it.
function retryUnavailable(stage: 'read' | 'write' | 'cleanup', hour?: string) {
  warnExceptInTest(JSON.stringify({ type: 'routing_usage_rollup_retry_unavailable', stage, hour }));
}

/**
 * Takes up to `MAX_SCHEDULED_HOURS` of `pending` in order, passing over hours whose retry is
 * not yet due. Without readable retry state every remaining hour is eligible.
 */
async function selectScheduledHours(pending: string[], nowMs: number) {
  const selected: string[] = [];
  const deferred: string[] = [];
  const retries = new Map<string, RetryState>();
  let redis: RedisClient | null = null;
  try {
    redis = await getRedisClient();
  } catch {
    retryUnavailable('read');
  }
  let retryStateAvailable = redis !== null;
  for (
    let offset = 0;
    offset < pending.length && selected.length < MAX_SCHEDULED_HOURS;
    offset += RETRY_READ_BATCH
  ) {
    const batch = pending.slice(offset, offset + RETRY_READ_BATCH);
    let values: unknown[] = [];
    if (redis && retryStateAvailable) {
      try {
        values = await redis.mget<unknown[]>(...batch.map(autoRoutingUsageHourRetryRedisKey));
      } catch {
        retryStateAvailable = false;
        retryUnavailable('read');
      }
    }
    for (const [index, hour] of batch.entries()) {
      if (selected.length >= MAX_SCHEDULED_HOURS) break;
      const state = parseRetryState(values[index]);
      if (state) retries.set(hour, state);
      if (state && state.retryAt > nowMs) deferred.push(hour);
      else selected.push(hour);
    }
  }
  return { selected, deferred, retries, retryStateAvailable };
}

/**
 * Records each failure with its retry time counted from when the hour failed, and clears the
 * state of retried hours that built.
 */
async function recordRetries({
  failedAt,
  built,
  retries,
}: {
  failedAt: Map<string, number>;
  built: string[];
  retries: Map<string, RetryState>;
}) {
  const cleared = built.filter(hour => retries.has(hour));
  if (failedAt.size === 0 && cleared.length === 0) return;
  let redis: RedisClient;
  try {
    redis = await getRedisClient();
  } catch {
    retryUnavailable('write');
    return;
  }
  for (const [hour, failureTime] of failedAt) {
    const failures = (retries.get(hour)?.failures ?? 0) + 1;
    const delay = retryDelayMs(failures);
    const retryAt = failureTime + delay;
    try {
      await redis.set(
        autoRoutingUsageHourRetryRedisKey(hour),
        JSON.stringify({ failures, retryAt }),
        { px: delay + RETRY_MEMORY_MS }
      );
      warnExceptInTest(
        JSON.stringify({
          type: 'routing_usage_rollup_hour_retry',
          hour,
          failures,
          retryAt: new Date(retryAt).toISOString(),
        })
      );
    } catch {
      retryUnavailable('write', hour);
    }
  }
  for (const hour of cleared) {
    try {
      await redis.del(autoRoutingUsageHourRetryRedisKey(hour));
    } catch {
      retryUnavailable('cleanup', hour);
    }
  }
}

// Contiguous [start, end) ranges of `hours`, oldest first.
function hourRanges(hours: string[]) {
  const ranges: { start: string; end: string }[] = [];
  for (const ms of hours.map(hour => Date.parse(hour)).sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && Date.parse(last.end) === ms) {
      last.end = new Date(ms + HOUR_MS).toISOString();
    } else {
      ranges.push({ start: new Date(ms).toISOString(), end: new Date(ms + HOUR_MS).toISOString() });
    }
  }
  return ranges;
}

export type ScheduledRoutingUsageBuild = {
  window: { start: string; end: string };
  pending: number;
  missing: string[];
  stale: string[];
  selected: string[];
  built: string[];
  failed: string[];
  overBudget: string[];
  deferred: string[];
  remaining: number;
  mismatches: RoutingUsageMismatch[];
  withoutTaskCoverage: string[];
  retryStateAvailable: boolean;
  durationMs: number;
};

/**
 * One scheduled pass over the rolling history window, from `SCHEDULED_HISTORY_HOURS` back
 * but never before routing capture began. Builds at most `MAX_SCHEDULED_HOURS` missing or
 * stale settled hours, newest first, within `deadline`. A failed or timed-out hour waits in
 * an expiring Redis key before its next attempt, and older hours keep progressing meanwhile.
 * Logs one `routing_usage_rollup_run` line with progress, coverage gaps, failures, runtime and
 * the request count and spend differences of each mismatched hour.
 */
export async function buildScheduledAutoRoutingUsageHours({
  db,
  now,
  deadline,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
}): Promise<ScheduledRoutingUsageBuild> {
  const runStartedAt = Date.now();
  const end = settledRoutingEnd(now);
  const start = Math.max(
    end - SCHEDULED_HISTORY_HOURS * HOUR_MS,
    Date.parse(AUTO_ROUTING_USAGE_CAPTURE_START)
  );
  const inventory =
    end > start
      ? await inventoryRoutingHours({
          db,
          now,
          start,
          end,
          deadline,
          includeStale: true,
          retryUnmatched: false,
        })
      : { pending: [], missing: [], stale: [], withoutTaskCoverage: new Set<string>() };
  const { selected, deferred, retries, retryStateAvailable } = await selectScheduledHours(
    inventory.pending,
    now.getTime()
  );
  const { built, failed, overBudget, failedAt, mismatches, attempted } = await buildRoutingHours(
    db,
    selected,
    deadline,
    inventory.withoutTaskCoverage,
    { readDifferences: true }
  );
  // Retry times share the run's clock, `now`, advanced by the time elapsed until each failure.
  const failureTimes = new Map(
    [...failedAt].map(([hour, at]) => [hour, now.getTime() + (at - runStartedAt)])
  );
  await recordRetries({ failedAt: failureTimes, built, retries });
  const summary: ScheduledRoutingUsageBuild = {
    window: {
      start: new Date(start).toISOString(),
      end: new Date(Math.max(start, end)).toISOString(),
    },
    pending: inventory.pending.length,
    missing: inventory.missing,
    stale: inventory.stale,
    selected,
    built,
    failed,
    overBudget,
    deferred,
    remaining: inventory.pending.length - attempted - deferred.length,
    mismatches,
    withoutTaskCoverage: [...inventory.withoutTaskCoverage].sort(),
    retryStateAvailable,
    durationMs: Date.now() - runStartedAt,
  };
  const gaps = hourRanges(inventory.missing);
  logExceptInTest(
    JSON.stringify({
      type: 'routing_usage_rollup_run',
      windowStart: summary.window.start,
      windowEnd: summary.window.end,
      pendingHours: summary.pending,
      missingHours: summary.missing.length,
      staleHours: summary.stale.length,
      coverageGaps: gaps.slice(0, MAX_LOGGED_ENTRIES),
      coverageGapCount: gaps.length,
      selected,
      built,
      failed,
      overBudget,
      deferred: deferred.slice(0, MAX_LOGGED_ENTRIES),
      deferredCount: deferred.length,
      remainingHours: summary.remaining,
      mismatches,
      hoursWithoutTaskCoverage: summary.withoutTaskCoverage.length,
      retryStateAvailable,
      durationMs: summary.durationMs,
    })
  );
  return summary;
}
