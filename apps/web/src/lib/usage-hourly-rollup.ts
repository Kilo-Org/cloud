import { and, eq, gte, lte, sql } from 'drizzle-orm';

import { usage_hourly, usage_hourly_hours } from '@kilocode/db/schema';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { HOUR_SETTLE_MS } from '@/lib/leaderboard-usage-hourly-rollup';

/**
 * The first hour built into `usage_hourly`. Hours before it are never built.
 * Migration 0399 created the `usage_hourly` partitions from 2025-04; to
 * backfill earlier months, move this back and make sure their partitions exist.
 */
export const USAGE_HOURLY_START = '2025-04-01T00:00:00.000Z';

const HOUR_MS = 60 * 60 * 1000;
const INSERT_BATCH_SIZE = 1_000;

// A busy hour is ~800k usage rows, so a 5-minute slice reads ~70k and takes
// about 0.2s warm. Slicing keeps each statement short on the primary.
const SLICE_MS = 5 * 60 * 1000;
// Capping each hour at half the run's budget keeps one slow hour, which a
// later run would restart from scratch, from starving the hours after it.
export const HOUR_BUDGET_MS = 100_000;
const SLICE_STATEMENT_TIMEOUT_MS = 60_000;
// The default 32MB spills the usage-side hash join to disk at a busy hour.
const SLICE_WORK_MEM = '128MB';
// Matches the 256-character cap the lookup tables assume.
const DIMENSION_MAX_LENGTH = 256;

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
};

type UsageHourlyRow = UsageHourlyKey & Measures;

type SliceAggregateRow = UsageHourlyKey & { unmapped: boolean } & {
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
] as const satisfies readonly (keyof Measures)[];

/** The first and last eligible hour starts at `now`, in epoch milliseconds, or null if none. */
function eligibleRange(now: Date): { firstMs: number; lastMs: number } | null {
  const firstMs = Date.parse(USAGE_HOURLY_START);
  const lastMs = Math.floor((now.getTime() - HOUR_SETTLE_MS) / HOUR_MS) * HOUR_MS - HOUR_MS;
  return lastMs >= firstMs ? { firstMs, lastMs } : null;
}

/**
 * The hours that may be built at `now`, as ISO strings, in build order: every
 * hour from `USAGE_HOURLY_START` that has settled for `HOUR_SETTLE_MS`.
 *
 * The latest hour comes first, so an hour that is slow or keeps failing, or a
 * backlog, never keeps the freshest data from being built. The rest is grouped by UTC month. Months run
 * newest first, and hours within a month oldest first. The usage dashboard's
 * coverage grows by whole months ending at the previous month, so a backfill
 * finishes the newest month before starting an older one, and the current
 * month always comes first so it stays fresh.
 */
export function eligibleUsageHourlyHours(now: Date): string[] {
  const range = eligibleRange(now);
  if (!range) return [];
  const first = new Date(range.firstMs);
  const last = new Date(range.lastMs);
  const hours: string[] = [new Date(range.lastMs).toISOString()];
  let monthIndex = last.getUTCFullYear() * 12 + last.getUTCMonth();
  const firstMonthIndex = first.getUTCFullYear() * 12 + first.getUTCMonth();
  for (; monthIndex >= firstMonthIndex; monthIndex--) {
    const monthStartMs = Date.UTC(Math.floor(monthIndex / 12), monthIndex % 12, 1);
    const nextMonthStartMs = Date.UTC(Math.floor((monthIndex + 1) / 12), (monthIndex + 1) % 12, 1);
    const toMs = Math.min(range.lastMs - HOUR_MS, nextMonthStartMs - HOUR_MS);
    for (let ms = Math.max(range.firstMs, monthStartMs); ms <= toMs; ms += HOUR_MS) {
      hours.push(new Date(ms).toISOString());
    }
  }
  return hours;
}

async function aggregateSlice(
  db: DrizzleDatabase,
  start: string,
  end: string
): Promise<SliceAggregateRow[]> {
  // The metadata row is written in the same statement as its usage row with the
  // same `created_at`, so bounding both sides by the slice lets the planner range
  // scan each `created_at` index instead of probing metadata by id.
  // `latency` and `generation_time` are gateway-measured milliseconds stored as
  // `real`; they are rounded per row so the sums are whole milliseconds.
  // Grouping by the text user and organization ids before mapping them to
  // numeric ids probes `kilocode_users` and `organizations` once per group
  // instead of once per usage row. Usage whose user is not in `kilocode_users`,
  // such as anonymous `anon:` usage, is kept with a NULL user so global totals
  // stay complete. Usage whose organization is not in `organizations` comes
  // back with `unmapped` set and is only counted, not stored, so it never turns
  // into personal usage.
  return await db.transaction(async tx => {
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${SLICE_STATEMENT_TIMEOUT_MS}'`));
    await tx.execute(sql.raw(`SET LOCAL work_mem = '${SLICE_WORK_MEM}'`));
    const result = await tx.execute<SliceAggregateRow>(sql`
      WITH slice AS (
        SELECT
          mu.kilo_user_id,
          mu.organization_id,
          left(mu.model, ${DIMENSION_MAX_LENGTH}) AS model,
          left(mu.requested_model, ${DIMENSION_MAX_LENGTH}) AS requested_model,
          meta.auto_model_id,
          left(mu.provider, ${DIMENSION_MAX_LENGTH}) AS provider,
          left(mu.inference_provider, ${DIMENSION_MAX_LENGTH}) AS inference_provider,
          meta.feature_id,
          meta.mode_id,
          left(mu.project_id, ${DIMENSION_MAX_LENGTH}) AS project,
          COALESCE(meta.is_user_byok, false) AS is_user_byok,
          COALESCE(meta.is_free, false) AS is_free,
          COUNT(*) AS request_count,
          SUM(mu.input_tokens) AS input_tokens,
          SUM(mu.output_tokens) AS output_tokens,
          SUM(mu.cache_write_tokens) AS cache_write_tokens,
          SUM(mu.cache_hit_tokens) AS cache_hit_tokens,
          SUM(mu.cost) AS cost_microdollars,
          COALESCE(SUM(meta.market_cost), 0) AS market_cost_microdollars,
          COUNT(*) FILTER (WHERE mu.has_error) AS error_count,
          COUNT(*) FILTER (WHERE meta.cancelled) AS cancelled_count,
          COALESCE(SUM(round(meta.latency)::bigint), 0) AS latency_ms_sum,
          COUNT(meta.latency) AS latency_count,
          COALESCE(SUM(round(meta.generation_time)::bigint), 0) AS generation_time_ms_sum,
          COUNT(meta.generation_time) AS generation_time_count
        FROM microdollar_usage mu
        LEFT JOIN microdollar_usage_metadata meta
          ON meta.id = mu.id
          AND meta.created_at >= ${start}
          AND meta.created_at < ${end}
        WHERE mu.created_at >= ${start}
          AND mu.created_at < ${end}
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12
      )
      SELECT
        u.user_numeric_id,
        o.organization_numeric_id,
        (slice.organization_id IS NOT NULL AND o.organization_numeric_id IS NULL) AS unmapped,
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
        slice.generation_time_count::text AS generation_time_count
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
 * Merges a slice into `rows` and returns the number of usage rows it skipped
 * and the number it kept without a user.
 */
function mergeSlice(
  rows: Map<string, UsageHourlyRow>,
  aggregates: SliceAggregateRow[]
): { skipped: number; userless: number } {
  let skipped = 0;
  let userless = 0;
  for (const aggregate of aggregates) {
    if (aggregate.unmapped) {
      skipped += Number(aggregate.request_count);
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
  return { skipped, userless };
}

type Tx = Parameters<Parameters<DrizzleDatabase['transaction']>[0]>[0];

type LookupTable = 'usage_model' | 'usage_provider' | 'usage_project';

/**
 * Maps each distinct non-null value to its id in the lookup `table` (whose id
 * column is `<table>_id` and value column is `<table>`), inserting the values
 * that are missing. Existing values are read first and only the missing ones are
 * inserted, so the serial is not advanced for every hour's known values. Missing
 * values are inserted in sorted order so concurrent builds of different hours
 * lock the unique index entries in the same order.
 */
async function resolveLookupIds(
  tx: Tx,
  table: LookupTable,
  values: Iterable<string | null>
): Promise<Map<string, number>> {
  const distinct = [...new Set([...values].filter((value): value is string => value !== null))];
  const ids = new Map<string, number>();
  const tableId = sql.identifier(table);
  const idColumn = sql.identifier(`${table}_id`);
  const select = async (wanted: string[]) => {
    const result = await tx.execute<{ id: number; value: string }>(sql`
      SELECT ${idColumn} AS id, ${tableId} AS value
      FROM ${tableId}
      WHERE ${tableId} IN (SELECT jsonb_array_elements_text(${JSON.stringify(wanted)}::jsonb))
    `);
    for (const row of result.rows) ids.set(row.value, row.id);
  };

  for (let index = 0; index < distinct.length; index += INSERT_BATCH_SIZE) {
    await select(distinct.slice(index, index + INSERT_BATCH_SIZE));
  }
  const missing = distinct.filter(value => !ids.has(value)).sort();
  for (let index = 0; index < missing.length; index += INSERT_BATCH_SIZE) {
    const batch = missing.slice(index, index + INSERT_BATCH_SIZE);
    await tx.execute(sql`
      INSERT INTO ${tableId} (${tableId})
      SELECT value FROM jsonb_array_elements_text(${JSON.stringify(batch)}::jsonb) AS value
      ORDER BY value
      ON CONFLICT DO NOTHING
    `);
    // Also picks up values another build inserted in the meantime.
    await select(batch);
  }
  return ids;
}

export type UsageHourlyHourBuild = {
  rows: number;
  /** Usage rows left out because their organization is not in `organizations`. */
  skippedRows: number;
  /** Usage rows kept with a NULL user, such as anonymous usage. */
  userlessRows: number;
  durationMs: number;
  slices: number;
  slowestSliceMs: number;
};

/** An hour left unbuilt without writing anything, because `deadline` passed. */
export type UsageHourlyHourStop = { stopped: 'deadline' };

function postgresErrorCode(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return null;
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
  let userlessRows = 0;
  let slices = 0;
  let slowestSliceMs = 0;
  let stage: { name: 'read'; sliceStart: string } | { name: 'write' } | null = null;

  try {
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
      userlessRows += merged.userless;
    }

    const merged = [...rows.values()];

    stage = { name: 'write' };
    await db.transaction(async tx => {
      // Serializes concurrent rebuilds of the same hour, so an overlapping run
      // replaces the first run's committed rows instead of duplicating them.
      // The key is the hour number since the epoch.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('usage_hourly'), (extract(epoch FROM ${hourStart}::timestamptz) / 3600)::int)`
      );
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

      const values = merged.map(row => ({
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
      }));

      // An hour's rows commit together with its `usage_hourly_hours` row, so an
      // unrecorded hour has no rows and its first build skips the delete.
      const [recorded] = await tx
        .select({ hour: usage_hourly_hours.hour })
        .from(usage_hourly_hours)
        .where(eq(usage_hourly_hours.hour, hourStart));
      if (recorded) {
        await tx.execute(sql`DELETE FROM usage_hourly WHERE hour = ${hourStart}`);
      }
      for (let index = 0; index < values.length; index += INSERT_BATCH_SIZE) {
        await tx.insert(usage_hourly).values(values.slice(index, index + INSERT_BATCH_SIZE));
      }
      await tx
        .insert(usage_hourly_hours)
        .values({ hour: hourStart, rows: values.length })
        .onConflictDoUpdate({
          target: usage_hourly_hours.hour,
          set: { rows: values.length, built_at: sql`now()` },
        });
    });

    const build = {
      rows: merged.length,
      skippedRows,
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
  stoppedBy: 'deadline' | null;
  durationMs: number;
};

/**
 * Builds the eligible hours that are not recorded in `usage_hourly_hours` yet,
 * in the order of `eligibleUsageHourlyHours`, stopping at `deadline`, even
 * partway through an hour: the latest hour, then months newest first and hours
 * oldest first within a month. Neither a backlog in an older month nor a stuck
 * older hour delays the latest hour; in steady state only the last few hours of
 * the current month are unbuilt, and they are built latest first, then oldest
 * first.
 * Each hour is built once and written whole, so readers never see a partly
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
  const range = eligibleRange(now);
  const eligible = eligibleUsageHourlyHours(now);
  // One range query covers every eligible hour, however far back the backfill goes.
  const recorded = range
    ? await db
        .select({ hour: usage_hourly_hours.hour })
        .from(usage_hourly_hours)
        .where(
          and(
            gte(usage_hourly_hours.hour, new Date(range.firstMs).toISOString()),
            lte(usage_hourly_hours.hour, new Date(range.lastMs).toISOString())
          )
        )
    : [];
  const recordedMs = new Set(recorded.map(row => Date.parse(row.hour)));
  const toBuild = eligible.filter(hourStart => !recordedMs.has(Date.parse(hourStart)));

  const built: UsageHourlyBuildSummary['built'] = [];
  const failed: string[] = [];
  const overBudget: string[] = [];
  let attempted = 0;
  let stoppedBy: UsageHourlyBuildSummary['stoppedBy'] = null;
  for (const hourStart of toBuild) {
    if (Date.now() >= deadline) {
      stoppedBy = 'deadline';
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
