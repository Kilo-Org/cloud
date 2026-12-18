import { randomUUID } from 'node:crypto';
import { and, eq, gte, isNull, lte, sql } from 'drizzle-orm';

import { usage_hourly, usage_hourly_hours, usage_hourly_late_arrivals } from '@kilocode/db/schema';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { USAGE_HOURLY_START } from '@kilocode/web-shared/lib/usage-rollup';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { resolveLookupIds } from '@kilocode/db/lookup-ids';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';

export { USAGE_HOURLY_START };

// Allow routine in-flight writes to finish before the :07 run. Later queue
// deliveries and replays mark the original UTC hour for repair at ingestion.
const HOUR_SETTLE_MS = 5 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;
const INSERT_BATCH_SIZE = 1_000;

// A busy hour is ~800k usage rows, so a 5-minute slice reads ~70k and takes
// about 0.2s warm. Slicing keeps each statement short on the primary.
export const SLICE_MS = 5 * 60 * 1000;
// Capping each hour at half the run's budget keeps one slow hour, which a
// later run would restart from scratch, from starving the hours after it.
export const HOUR_BUDGET_MS = 100_000;
// A full hour takes about 22-34s on production, so an hour started with less
// than this left would likely hit the run deadline and be thrown away, since an
// hour that is stopped writes nothing and the next run restarts it from scratch.
export const MIN_HOUR_START_BUDGET_MS = 35_000;
const SLICE_STATEMENT_TIMEOUT_MS = 60_000;
// The default 32MB spills the usage-side hash join to disk at a busy hour.
export const SLICE_WORK_MEM = '128MB';

type UsageHourlyKey = {
  user_numeric_id: number | null;
  organization_numeric_id: number | null;
  model: string | null;
  requested_model: string | null;
  auto_model_id: number | null;
  provider: string | null;
  inference_provider: string | null;
  feature_id: number | null;
  mode_id: number | null;
  project: string | null;
  is_user_byok: boolean;
  is_free: boolean;
};

type Measures = {
  request_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_hit_tokens: number;
  cost_microdollars: number;
  market_cost_microdollars: number;
  error_count: number;
  cancelled_count: number;
  latency_ms_sum: number;
  latency_count: number;
  generation_time_ms_sum: number;
  generation_time_count: number;
  direct_selection_request_count: number;
  direct_selection_error_count: number;
  direct_selection_cost_microdollars: number;
  direct_selection_market_cost_microdollars: number;
};

type UsageHourlyRow = UsageHourlyKey & Measures;

type SliceAggregateRow = UsageHourlyKey & { unmapped: boolean; sales_demo: boolean } & {
  [K in keyof Measures]: string;
};

const MEASURE_NAMES = [
  'request_count',
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'error_count',
  'cancelled_count',
  'latency_ms_sum',
  'latency_count',
  'generation_time_ms_sum',
  'generation_time_count',
  'direct_selection_request_count',
  'direct_selection_error_count',
  'direct_selection_cost_microdollars',
  'direct_selection_market_cost_microdollars',
] as const satisfies readonly (keyof Measures)[];

/**
 * The hours that may be built at `now`, newest first, as ISO strings: every
 * hour from `USAGE_HOURLY_START` that has settled for `HOUR_SETTLE_MS`.
 */
export function eligibleUsageHourlyHours(now: Date): string[] {
  const startMs = Date.parse(USAGE_HOURLY_START);
  const latestEndMs = Math.floor((now.getTime() - HOUR_SETTLE_MS) / HOUR_MS) * HOUR_MS;
  const hours: string[] = [];
  for (let endMs = latestEndMs; endMs - HOUR_MS >= startMs; endMs -= HOUR_MS) {
    hours.push(new Date(endMs - HOUR_MS).toISOString());
  }
  return hours;
}

async function aggregateSlice(
  db: DrizzleDatabase,
  start: string,
  end: string
): Promise<SliceAggregateRow[]> {
  // `latency` and `generation_time` are gateway-measured milliseconds stored as
  // `real`; they are rounded per row so the sums are whole milliseconds.
  // Grouping by the text user and organization ids before mapping them to
  // numeric ids probes `kilocode_users` and `organizations` once per group
  // instead of once per usage row. Usage whose user is not in `kilocode_users`,
  // such as anonymous `anon:` usage, is kept with a NULL user so global totals
  // stay complete. Usage whose organization is not in `organizations` comes
  // back with `unmapped` set and is only counted, not stored, so it never turns
  // into personal usage. Usage of a sales demo organization, deleted or not,
  // comes back with `sales_demo` set and is only counted too: it is synthetic,
  // and the daily demo reset deletes and re-seeds it, which an hour that is
  // built once cannot follow.
  return await db.transaction(async tx => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${SLICE_STATEMENT_TIMEOUT_MS}'`));
    await tx.execute(sql.raw(`SET LOCAL work_mem = '${SLICE_WORK_MEM}'`));
    const result = await tx.execute<SliceAggregateRow>(sql`
      WITH slice AS (
        SELECT
          kilo_user_id,
          organization_id,
          model,
          requested_model,
          auto_model_id,
          provider,
          inference_provider,
          feature_id,
          mode_id,
          project,
          is_user_byok,
          is_free,
          COUNT(*) AS request_count,
          SUM(input_tokens) AS input_tokens,
          SUM(output_tokens) AS output_tokens,
          SUM(cache_write_tokens) AS cache_write_tokens,
          SUM(cache_hit_tokens) AS cache_hit_tokens,
          SUM(cost_microdollars) AS cost_microdollars,
          COALESCE(SUM(market_cost), 0) AS market_cost_microdollars,
          COUNT(*) FILTER (WHERE has_error) AS error_count,
          COUNT(*) FILTER (WHERE cancelled) AS cancelled_count,
          COALESCE(SUM(round(latency)::bigint), 0) AS latency_ms_sum,
          COUNT(latency) AS latency_count,
          COALESCE(SUM(round(generation_time)::bigint), 0) AS generation_time_ms_sum,
          COUNT(generation_time) AS generation_time_count,
          COUNT(*) FILTER (WHERE is_direct_selection) AS direct_selection_request_count,
          COUNT(*) FILTER (WHERE is_direct_selection AND has_error)
            AS direct_selection_error_count,
          COALESCE(SUM(cost_microdollars) FILTER (WHERE is_direct_selection), 0)
            AS direct_selection_cost_microdollars,
          COALESCE(SUM(market_cost) FILTER (WHERE is_direct_selection), 0)
            AS direct_selection_market_cost_microdollars
        FROM (${usageHourlyRequestSource(start, end)}) AS requests
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
      )
      SELECT
        u.user_numeric_id,
        o.organization_numeric_id,
        (slice.organization_id IS NOT NULL AND o.organization_numeric_id IS NULL) AS unmapped,
        ${isSalesDemoSettings(sql.raw('o.settings'))} AS sales_demo,
        slice.model,
        slice.requested_model,
        slice.auto_model_id,
        slice.provider,
        slice.inference_provider,
        slice.feature_id,
        slice.mode_id,
        slice.project,
        slice.is_user_byok,
        slice.is_free,
        slice.request_count::text AS request_count,
        slice.input_tokens::text AS input_tokens,
        slice.output_tokens::text AS output_tokens,
        slice.cache_write_tokens::text AS cache_write_tokens,
        slice.cache_hit_tokens::text AS cache_hit_tokens,
        slice.cost_microdollars::text AS cost_microdollars,
        slice.market_cost_microdollars::text AS market_cost_microdollars,
        slice.error_count::text AS error_count,
        slice.cancelled_count::text AS cancelled_count,
        slice.latency_ms_sum::text AS latency_ms_sum,
        slice.latency_count::text AS latency_count,
        slice.generation_time_ms_sum::text AS generation_time_ms_sum,
        slice.generation_time_count::text AS generation_time_count,
        slice.direct_selection_request_count::text AS direct_selection_request_count,
        slice.direct_selection_error_count::text AS direct_selection_error_count,
        slice.direct_selection_cost_microdollars::text AS direct_selection_cost_microdollars,
        slice.direct_selection_market_cost_microdollars::text
          AS direct_selection_market_cost_microdollars
      FROM slice
      LEFT JOIN kilocode_users u ON u.id = slice.kilo_user_id
      LEFT JOIN organizations o ON o.id = slice.organization_id
    `);
    return result.rows;
  });
}

function keyOf(row: UsageHourlyKey): string {
  return JSON.stringify([
    row.user_numeric_id,
    row.organization_numeric_id,
    row.model,
    row.requested_model,
    row.auto_model_id,
    row.provider,
    row.inference_provider,
    row.feature_id,
    row.mode_id,
    row.project,
    row.is_user_byok,
    row.is_free,
  ]);
}

/**
 * Merges a slice into `rows` and returns the number of usage rows it skipped,
 * the number it left out as sales demo usage, and the number it kept without a
 * user.
 */
function mergeSlice(
  rows: Map<string, UsageHourlyRow>,
  aggregates: SliceAggregateRow[]
): { skipped: number; salesDemo: number; userless: number } {
  let skipped = 0;
  let salesDemo = 0;
  let userless = 0;
  for (const aggregate of aggregates) {
    if (aggregate.unmapped) {
      skipped += Number(aggregate.request_count);
      continue;
    }
    if (aggregate.sales_demo) {
      salesDemo += Number(aggregate.request_count);
      continue;
    }
    if (aggregate.user_numeric_id === null) userless += Number(aggregate.request_count);
    const measures = Object.fromEntries(
      MEASURE_NAMES.map(name => [name, Number(aggregate[name])])
    ) as Measures;
    const key = keyOf(aggregate);
    const existing = rows.get(key);
    if (existing) {
      for (const name of MEASURE_NAMES) existing[name] += measures[name];
    } else {
      rows.set(key, {
        user_numeric_id: aggregate.user_numeric_id,
        organization_numeric_id: aggregate.organization_numeric_id,
        model: aggregate.model,
        requested_model: aggregate.requested_model,
        auto_model_id: aggregate.auto_model_id,
        provider: aggregate.provider,
        inference_provider: aggregate.inference_provider,
        feature_id: aggregate.feature_id,
        mode_id: aggregate.mode_id,
        project: aggregate.project,
        is_user_byok: aggregate.is_user_byok,
        is_free: aggregate.is_free,
        ...measures,
      });
    }
  }
  return { skipped, salesDemo, userless };
}

export type UsageHourlyHourBuild = {
  rows: number;
  /** Usage rows left out because their organization is not in `organizations`. */
  skippedRows: number;
  /** Usage rows left out because their organization is a sales demo. */
  salesDemoRows: number;
  /** Usage rows kept with a NULL user, such as anonymous usage. */
  userlessRows: number;
  durationMs: number;
  slices: number;
  slowestSliceMs: number;
};

/** Leave the previous build intact if the budget expires or a newer build won. */
export type UsageHourlyHourStop = { stopped: 'deadline' | 'superseded' };

function postgresErrorCode(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return null;
}

/** Orders by organization, personal usage first, then by user, usage without one last. */
function compareByScope(a: UsageHourlyKey, b: UsageHourlyKey): number {
  return (
    compareNullable(a.organization_numeric_id, b.organization_numeric_id, 'first') ||
    compareNullable(a.user_numeric_id, b.user_numeric_id, 'last')
  );
}

function compareNullable(a: number | null, b: number | null, nulls: 'first' | 'last'): number {
  if (a === b) return 0;
  if (a === null) return nulls === 'first' ? -1 : 1;
  if (b === null) return nulls === 'first' ? 1 : -1;
  return a - b;
}

/**
 * Aggregates one UTC hour of usage 5 minutes at a time, then replaces that
 * hour's rollup rows and records the hour in one transaction. `hourStart` is
 * an ISO string on the hour. `deadline` is checked before every slice; an hour
 * stopped by it writes nothing. A failure is logged with the hour, the stage
 * and the slice, then rethrown.
 */
export async function rebuildUsageHourlyHour(
  hourStart: string,
  { db, deadline }: { db: DrizzleDatabase; deadline?: number }
): Promise<UsageHourlyHourBuild | UsageHourlyHourStop> {
  const startedAt = Date.now();
  const hourStartMs = Date.parse(hourStart);
  const rows = new Map<string, UsageHourlyRow>();
  let skippedRows = 0;
  let salesDemoRows = 0;
  let userlessRows = 0;
  let slices = 0;
  let slowestSliceMs = 0;
  let stage: { name: 'read'; sliceStart: string } | { name: 'write' } | null = null;

  try {
    // Claim only signals visible before the first slice. A failed build leaves its
    // claims in the queue, so the next attempt can take them over without a lease.
    const claimId = randomUUID();
    const {
      rows: [prior],
    } = await db.execute<{ built_at: string | null }>(sql`
      WITH claimed AS (
        UPDATE usage_hourly_late_arrivals SET claim_id = ${claimId} WHERE hour = ${hourStart}
      )
      SELECT (SELECT built_at::text FROM usage_hourly_hours WHERE hour = ${hourStart}) AS built_at
    `);
    for (let sliceStartMs = hourStartMs; sliceStartMs < hourStartMs + HOUR_MS;) {
      const start = new Date(sliceStartMs).toISOString();
      sliceStartMs += SLICE_MS;
      const end = new Date(sliceStartMs).toISOString();
      stage = { name: 'read', sliceStart: start };
      if (deadline !== undefined && Date.now() >= deadline) {
        logExceptInTest(
          JSON.stringify({
            type: 'usage_hourly_rollup_hour_stopped',
            hourStart,
            stopped: 'deadline',
            sliceStart: start,
            slices,
            durationMs: Date.now() - startedAt,
          })
        );
        return { stopped: 'deadline' };
      }
      const readStartedAt = Date.now();
      const aggregates = await aggregateSlice(db, start, end);
      slowestSliceMs = Math.max(slowestSliceMs, Date.now() - readStartedAt);
      slices++;
      const merged = mergeSlice(rows, aggregates);
      skippedRows += merged.skipped;
      salesDemoRows += merged.salesDemo;
      userlessRows += merged.userless;
    }

    const merged = [...rows.values()];

    stage = { name: 'write' };
    const published = await db.transaction(async tx => {
      // Serialize publication and check the marker again after acquiring the lock.
      // The key is the hour number since the epoch.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('usage_hourly'), (extract(epoch FROM ${hourStart}::timestamptz) / 3600)::int)`
      );
      // An overlapping build can have seen different slice contents even with
      // the same initial signals. Compare in PostgreSQL at full precision.
      const {
        rows: [current],
      } = await tx.execute<{ superseded: boolean }>(sql`
        SELECT (SELECT built_at FROM usage_hourly_hours WHERE hour = ${hourStart})
          IS DISTINCT FROM ${prior.built_at}::timestamptz AS superseded
      `);
      if (current.superseded) return false;
      const modelIds = await resolveLookupIds(
        tx,
        'usage_model',
        merged.flatMap(row => [row.model, row.requested_model])
      );
      const providerIds = await resolveLookupIds(
        tx,
        'usage_provider',
        merged.flatMap(row => [row.provider, row.inference_provider])
      );
      const projectIds = await resolveLookupIds(
        tx,
        'usage_project',
        merged.map(row => row.project)
      );
      const idOf = (ids: Map<string, number>, value: string | null) =>
        value === null ? null : (ids.get(value) ?? null);

      // Reads are scoped by organization or user. Inserting in that order keeps
      // a scope's rows from one hour on few heap pages, instead of scattered
      // among every other scope's.
      const values = merged.toSorted(compareByScope).map(row => ({
        hour: hourStart,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_write_tokens: row.cache_write_tokens,
        cache_hit_tokens: row.cache_hit_tokens,
        cost_microdollars: row.cost_microdollars,
        market_cost_microdollars: row.market_cost_microdollars,
        latency_ms_sum: row.latency_ms_sum,
        generation_time_ms_sum: row.generation_time_ms_sum,
        user_numeric_id: row.user_numeric_id,
        organization_numeric_id: row.organization_numeric_id,
        model_id: idOf(modelIds, row.model),
        requested_model_id: idOf(modelIds, row.requested_model),
        auto_model_id: row.auto_model_id,
        provider_id: idOf(providerIds, row.provider),
        inference_provider_id: idOf(providerIds, row.inference_provider),
        feature_id: row.feature_id,
        mode_id: row.mode_id,
        project_id: idOf(projectIds, row.project),
        request_count: row.request_count,
        error_count: row.error_count,
        cancelled_count: row.cancelled_count,
        latency_count: row.latency_count,
        generation_time_count: row.generation_time_count,
        is_user_byok: row.is_user_byok,
        is_free: row.is_free,
        direct_selection_request_count: row.direct_selection_request_count,
        direct_selection_error_count: row.direct_selection_error_count,
        direct_selection_cost_microdollars: row.direct_selection_cost_microdollars,
        direct_selection_market_cost_microdollars: row.direct_selection_market_cost_microdollars,
      }));

      // The delete always runs, even for an hour without a `usage_hourly_hours`
      // row, so a missing row cannot make a rebuild duplicate the hour. On a
      // first build it matches nothing and, through the BRIN index on `hour`,
      // only scans the partition's not yet summarized tail.
      await tx.execute(sql`DELETE FROM usage_hourly WHERE hour = ${hourStart}`);
      for (let index = 0; index < values.length; index += INSERT_BATCH_SIZE) {
        await tx.insert(usage_hourly).values(values.slice(index, index + INSERT_BATCH_SIZE));
      }
      // The daily rollup rebuilds a day once one of its hours has a `built_at`
      // later than the latest one its last build read. Holding the day's lock
      // shared, which `rebuildUsageDailyDay` takes exclusively, and reading the
      // clock under it makes every hour committed after a daily build carry a
      // later `built_at` than that build saw. `now()` would not: it is the
      // transaction's start, so an hour that started earlier but committed
      // later could hide behind another hour's newer timestamp.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtext('usage_daily'), (${hourStart}::timestamptz AT TIME ZONE 'UTC')::date - '1970-01-01'::date)`
      );
      const completion = { rows: values.length, built_at: sql`clock_timestamp()` };
      await tx
        .insert(usage_hourly_hours)
        .values({ hour: hourStart, ...completion })
        .onConflictDoUpdate({
          target: usage_hourly_hours.hour,
          set: completion,
        });
      await tx
        .delete(usage_hourly_late_arrivals)
        .where(
          and(
            eq(usage_hourly_late_arrivals.hour, hourStart),
            eq(usage_hourly_late_arrivals.claim_id, claimId)
          )
        );
      return true;
    });
    if (!published) return { stopped: 'superseded' };

    const build = {
      rows: merged.length,
      skippedRows,
      salesDemoRows,
      userlessRows,
      durationMs: Date.now() - startedAt,
      slices,
      slowestSliceMs,
    };
    logExceptInTest(JSON.stringify({ type: 'usage_hourly_rollup_hour', hourStart, ...build }));
    return build;
  } catch (error) {
    // The Postgres code tells a statement timeout (57014) from other failures.
    // The message is left out: it repeats the query text.
    errorExceptInTest(
      JSON.stringify({
        type: 'usage_hourly_rollup_hour_failed',
        hourStart,
        stage: stage?.name ?? null,
        sliceStart: stage?.name === 'read' ? stage.sliceStart : null,
        slicesCompleted: slices,
        durationMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : typeof error,
        postgresCode: postgresErrorCode(error),
      })
    );
    throw error;
  }
}

export type UsageHourlyBuildSummary = {
  built: ({ hourStart: string } & UsageHourlyHourBuild)[];
  /** Hours whose build threw; each is logged and retried by the next run. */
  failed: string[];
  /** Hours that ran out of `HOUR_BUDGET_MS`; each is retried by the next run. */
  overBudget: string[];
  /** Eligible hours not attempted, or cut off by `deadline`, left for the next run. */
  remaining: string[];
  /**
   * Why the run stopped with hours left: `deadline` passed, or less than
   * `MIN_HOUR_START_BUDGET_MS` remained before it, too little to finish another hour.
   */
  stoppedBy: 'deadline' | 'insufficient_budget' | null;
  durationMs: number;
};

/**
 * Builds missing hours and hours marked for repair by a late usage write,
 * newest first, stopping at `deadline`, even partway through an hour. An hour
 * is only started with at least `MIN_HOUR_START_BUDGET_MS` left before it.
 * Newest first means a backlog of missed hours, or of unbuilt months during the
 * backfill, never delays the latest hour. It also finishes whole months newest
 * first, which is how the usage dashboard's coverage grows.
 * Each hour is replaced whole, so readers never see a partly
 * built hour. Neither a failed hour nor one that runs out of `HOUR_BUDGET_MS`
 * stops the run, so one bad hour cannot keep the other hours from being built.
 * Reads and writes go to `db`, the primary.
 */
export async function buildUsageHourlyHours({
  db,
  now,
  deadline,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
}): Promise<UsageHourlyBuildSummary> {
  const startedAt = Date.now();
  const eligible = eligibleUsageHourlyHours(now);
  const recorded =
    eligible.length === 0
      ? []
      : await db
          .select({ hour: usage_hourly_hours.hour })
          .from(usage_hourly_hours)
          .leftJoin(
            usage_hourly_late_arrivals,
            eq(usage_hourly_late_arrivals.hour, usage_hourly_hours.hour)
          )
          .where(
            and(
              isNull(usage_hourly_late_arrivals.hour),
              gte(usage_hourly_hours.hour, eligible[eligible.length - 1]),
              lte(usage_hourly_hours.hour, eligible[0])
            )
          );
  const recordedMs = new Set(recorded.map(row => Date.parse(row.hour)));
  const toBuild = eligible.filter(hourStart => !recordedMs.has(Date.parse(hourStart)));

  const built: UsageHourlyBuildSummary['built'] = [];
  const failed: string[] = [];
  const overBudget: string[] = [];
  let attempted = 0;
  let stoppedBy: UsageHourlyBuildSummary['stoppedBy'] = null;
  for (const hourStart of toBuild) {
    const budgetMs = deadline - Date.now();
    if (budgetMs <= 0) {
      stoppedBy = 'deadline';
      break;
    }
    if (budgetMs < MIN_HOUR_START_BUDGET_MS) {
      stoppedBy = 'insufficient_budget';
      break;
    }
    const hourDeadline = Math.min(deadline, Date.now() + HOUR_BUDGET_MS);
    let build: UsageHourlyHourBuild | UsageHourlyHourStop;
    try {
      build = await rebuildUsageHourlyHour(hourStart, { db, deadline: hourDeadline });
    } catch {
      // Already logged with its slice and Postgres code.
      failed.push(hourStart);
      attempted++;
      continue;
    }
    if ('stopped' in build) {
      if (build.stopped === 'superseded') {
        attempted++;
        continue;
      }
      if (Date.now() >= deadline) {
        stoppedBy = 'deadline';
        break;
      }
      overBudget.push(hourStart);
    } else {
      built.push({ hourStart, ...build });
    }
    attempted++;
  }

  return {
    built,
    failed,
    overBudget,
    remaining: toBuild.slice(attempted),
    stoppedBy,
    durationMs: Date.now() - startedAt,
  };
}
