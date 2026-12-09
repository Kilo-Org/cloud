import { and, eq, gte, lt, sql, type SQL } from 'drizzle-orm';

import {
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { SOFT_DELETED_BLOCK_REASON_PREFIX } from '@kilocode/db/user-soft-delete-reasons';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { ROUTING_USAGE_ERASURE_LOCK } from '@/lib/usage-analytics/routing-usage-lock';
import { resolveLookupIds } from '@/lib/usage-analytics/lookup-ids';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import {
  isRoutingUsageCohort,
  isRoutingUsageRollupRow,
} from '@/lib/usage-analytics/routing-usage-cohort';
import {
  eligibleUsageHourlyHours,
  HOUR_BUDGET_MS,
  HOUR_SETTLE_MS,
  MIN_HOUR_START_BUDGET_MS,
  SLICE_MS,
  SLICE_WORK_MEM,
  USAGE_HOURLY_START,
} from '@/lib/usage-hourly-rollup';

const HOUR_MS = 60 * 60 * 1000;
const MAX_BACKFILL_HOURS = 30 * 24;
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
type BigintMeasure = (typeof BIGINT_MEASURES)[number];

type SliceAggregate = Omit<
  typeof auto_routing_usage_hourly.$inferInsert,
  | BigintMeasure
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
} & Record<BigintMeasure, string>;

type Aggregate = Omit<SliceAggregate, BigintMeasure> & Record<BigintMeasure, bigint>;

// Erasure writes the soft-delete reason and the synthetic email together. Either
// marks the account as erased, so routing reports never attribute usage to it.
function isErasedUser(user: SQL) {
  return sql`(${user}.blocked_reason LIKE ${`${SOFT_DELETED_BLOCK_REASON_PREFIX}%`}
    OR ${user}.google_user_email = 'deleted+' || ${user}.id || '@deleted.invalid')`;
}

function aggregateRoutingSlice(
  start: string,
  end: string,
  metadataWindow: { start: string; end: string }
) {
  return sql`
    WITH requests AS (
      SELECT source.*
      FROM (${usageHourlyRequestSource(start, end, metadataWindow)}) AS source
      WHERE ${isRoutingUsageCohort(sql`source.auto_model_id`, sql`source.is_classifier`)}
    )
    SELECT
      CASE WHEN ${isErasedUser(sql`u`)} THEN NULL ELSE u.user_numeric_id END AS user_numeric_id,
      o.organization_numeric_id,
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
      COUNT(r.generation_time)::integer AS generation_time_count
    FROM requests r
    LEFT JOIN kilocode_users u ON u.id = r.kilo_user_id
    LEFT JOIN organizations o ON o.id = r.organization_id
    WHERE (r.organization_id IS NULL OR o.organization_numeric_id IS NOT NULL)
      AND NOT ${isSalesDemoSettings(sql`o.settings`)}
    GROUP BY ${sql.raw(ROUTING_DIMENSIONS.map((_, index) => String(index + 1)).join(', '))}
  `;
}

function mergeRoutingSlice(hour: Map<string, Aggregate>, slice: SliceAggregate[]) {
  for (const row of slice) {
    const key = JSON.stringify(ROUTING_DIMENSIONS.map(dimension => row[dimension]));
    const existing = hour.get(key);
    if (existing) {
      for (const measure of COUNT_MEASURES) existing[measure] += row[measure];
      for (const measure of BIGINT_MEASURES) existing[measure] += BigInt(row[measure]);
      continue;
    }
    const bigintMeasures = Object.fromEntries(
      BIGINT_MEASURES.map(measure => [measure, BigInt(row[measure])])
    ) as Record<BigintMeasure, bigint>;
    hour.set(key, { ...row, ...bigintMeasures });
  }
}

function routingBigintValues(row: Record<BigintMeasure, bigint>) {
  return Object.fromEntries(
    BIGINT_MEASURES.map(name => [name, sql`${row[name].toString()}::bigint`])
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
  // General usage retains erased users for billing; routing does not. Compare
  // them as routing stores them, so erasure leaves compatibility unchanged.
  const generalDimensions = sql.join(
    GENERAL_DIMENSIONS.map(name =>
      name === 'user_numeric_id'
        ? sql`CASE WHEN ${isErasedUser(sql`u`)} THEN NULL ELSE g.user_numeric_id END AS user_numeric_id`
        : sql`g.${sql.identifier(name)}`
    ),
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
            SELECT ${generalDimensions}, ${measures}
            FROM ${usage_hourly} g
            LEFT JOIN kilocode_users u ON u.user_numeric_id = g.user_numeric_id
            WHERE g.hour = ${hour}::timestamptz
              AND ${isRoutingUsageRollupRow(sql`g.auto_model_id`, sql`g.model_id`)}
            GROUP BY ${sql.raw(GENERAL_DIMENSIONS.map((_, index) => String(index + 1)).join(', '))}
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
      (hour, rows, built_at, general_usage_built_at, general_usage_matches)
    SELECT ${hour}::timestamptz, ${rows}::integer, built_at, general_usage_built_at,
      general_usage_matches FROM stamp
    ON CONFLICT (hour) DO UPDATE SET
      rows = excluded.rows,
      built_at = excluded.built_at,
      general_usage_built_at = excluded.general_usage_built_at,
      general_usage_matches = excluded.general_usage_matches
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

function parseRoutingHour(value: string): number {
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
export async function rebuildRoutingUsageHour(
  hour: string,
  options: { db: DrizzleDatabase; deadline?: number }
): Promise<number> {
  return (await writeRoutingUsageHour(hour, options)).rows;
}

async function writeRoutingUsageHour(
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
    // Aggregation may read a user before a concurrent erasure commits. Holding
    // the erasure lock only for the write keeps erasure waits short, and the
    // scrub below then sees every erasure committed before this hour is replaced.
    await checkBudget();
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ROUTING_USAGE_ERASURE_LOCK}))`);
    await checkBudget();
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
    await tx.execute(sql`
      UPDATE ${auto_routing_usage_hourly} r SET user_numeric_id = NULL
      FROM kilocode_users u
      WHERE r.hour = ${start}::timestamptz
        AND u.user_numeric_id = r.user_numeric_id
        AND ${isErasedUser(sql`u`)}
    `);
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

export async function buildRoutingUsageHours({
  db,
  now,
  deadline,
  window,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
  window?: { start: string; end: string; retryUnmatched?: boolean };
}) {
  // Normal runs resume recent gaps without starting an implicit full-history backfill.
  const latestEnd = Math.floor((now.getTime() - HOUR_SETTLE_MS) / HOUR_MS) * HOUR_MS;
  const start = window ? parseRoutingHour(window.start) : latestEnd - MAX_BACKFILL_HOURS * HOUR_MS;
  const end = window ? parseRoutingHour(window.end) : latestEnd;
  if (
    window &&
    (start < Date.parse(USAGE_HOURLY_START) ||
      end > latestEnd ||
      end <= start ||
      end - start > MAX_BACKFILL_HOURS * HOUR_MS)
  ) {
    throw new Error(
      'Routing usage backfill requires a range of at most 30 days of settled UTC hours'
    );
  }
  const hours = eligibleUsageHourlyHours(now).filter(hour => {
    const ms = Date.parse(hour);
    return start <= ms && ms < end;
  });
  const recorded = await db.transaction(async tx => {
    await setRoutingStatementBudget(tx, deadline);
    return tx
      .select({
        hour: auto_routing_usage_hourly_hours.hour,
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
  const complete = new Set<number>();
  const withoutTaskCoverage = new Set<string>();
  for (const row of recorded) {
    const hour = new Date(row.hour).toISOString();
    if (!(row.compared && row.matches)) withoutTaskCoverage.add(hour);
    if (!row.hasGeneralBuild || (row.compared && (row.matches || !window?.retryUnmatched))) {
      complete.add(Date.parse(hour));
    }
  }
  const pending = hours.filter(hour => !complete.has(Date.parse(hour)));
  const built: string[] = [];
  const failed: string[] = [];
  const overBudget: string[] = [];
  let attempted = 0;
  for (const hour of pending) {
    if (deadline - Date.now() < MIN_HOUR_START_BUDGET_MS) break;
    attempted++;
    try {
      const startedAt = Date.now();
      const { rows, taskCoverage } = await writeRoutingUsageHour(hour, {
        db,
        deadline: Math.min(deadline, startedAt + HOUR_BUDGET_MS),
      });
      built.push(hour);
      if (taskCoverage === 'compatible') withoutTaskCoverage.delete(hour);
      else withoutTaskCoverage.add(hour);
      logExceptInTest(
        JSON.stringify({
          type: 'routing_usage_rollup_hour',
          hour,
          rows,
          taskCoverage,
          durationMs: Date.now() - startedAt,
        })
      );
    } catch (error) {
      const timedOut = isTimedOut(error);
      (timedOut ? overBudget : failed).push(hour);
      errorExceptInTest(
        JSON.stringify({ type: 'routing_usage_rollup_hour_failed', hour, timedOut })
      );
    }
  }
  const remaining = pending.slice(attempted);
  return {
    built,
    failed,
    overBudget,
    remaining,
    resumeEnd:
      remaining.length > 0 ? new Date(Date.parse(remaining[0]) + HOUR_MS).toISOString() : null,
    withoutTaskCoverage: [...withoutTaskCoverage].sort(),
  };
}
