import { and, eq, gte, lt, sql, type SQL } from 'drizzle-orm';

import {
  AUTO_ROUTING_ROLLUP_DIMENSIONS as DIMENSIONS,
  HOUR_MS,
  USAGE_HOURLY_SETTLE_MS,
  USAGE_ROLLUP_SHARED_BIGINT_MEASURES as BIGINT_MEASURES,
  USAGE_ROLLUP_SHARED_COUNT_MEASURES as COUNT_MEASURES,
  USAGE_ROLLUP_SHARED_DIMENSIONS as GENERAL_DIMENSIONS,
} from '@kilocode/db';
import {
  manual_request_label_usage_hourly,
  manual_request_label_usage_hourly_hours,
  usage_hourly,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { ACCOUNT_ERASURE_LOCK_KEY } from '@kilocode/db/account-erasure-lock';
import { resolveLookupIds } from '@kilocode/db/lookup-ids';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { manualRequestLabelJoinSql } from '@/lib/auto-routing-analytics/manual-request-label-join';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import {
  HOUR_BUDGET_MS,
  MIN_HOUR_START_BUDGET_MS,
  SLICE_MS,
  SLICE_WORK_MEM,
  USAGE_HOURLY_START,
} from '@/lib/usage-hourly-rollup';
import { AUTO_ROUTING_USAGE_CAPTURE_START } from '@/lib/auto-routing-usage-hourly-rollup';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const UTC_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00(?:\.000)?(?:Z|\+00:00)$/;
const INSERT_BATCH_SIZE = 1_000;
const STATEMENT_TIMEOUT_MS = 60_000;

type BigintMeasure = (typeof BIGINT_MEASURES)[number];

type SliceAggregate = Omit<
  typeof manual_request_label_usage_hourly.$inferInsert,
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

type Transaction = Parameters<Parameters<DrizzleDatabase['transaction']>[0]>[0];

export class ManualLabelHourDeadline extends Error {}

function aggregateSlice(
  start: string,
  end: string,
  metadataWindow: { start: string; end: string }
) {
  return sql`
    SELECT
      u.user_numeric_id,
      o.organization_numeric_id,
      r.model,
      r.requested_model,
      r.auto_model_id,
      r.provider,
      r.inference_provider,
      r.feature_id,
      r.mode_id,
      r.project,
      r.label_task_type AS task_type,
      r.label_subtask_type AS subtask_type,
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
    FROM (${manualRequestLabelJoinSql(start, end, { metadataWindow })}) r
    LEFT JOIN kilocode_users u ON u.id = r.kilo_user_id
    LEFT JOIN organizations o ON o.id = r.organization_id
    WHERE (r.organization_id IS NULL OR o.organization_numeric_id IS NOT NULL)
      AND NOT ${isSalesDemoSettings(sql`o.settings`)}
    GROUP BY ${sql.raw(DIMENSIONS.map((_, index) => String(index + 1)).join(', '))}
  `;
}

function mergeSlice(hour: Map<string, Aggregate>, slice: SliceAggregate[]) {
  for (const row of slice) {
    const key = JSON.stringify(DIMENSIONS.map(dimension => row[dimension]));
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

function bigintValues(row: Record<BigintMeasure, bigint>) {
  return Object.fromEntries(
    BIGINT_MEASURES.map(name => [name, sql`${row[name].toString()}::bigint`])
  ) as Record<BigintMeasure, SQL>;
}

/**
 * Records parity only if the general build seen before reading the slices is still current. The
 * marker comparison and the count comparison use the same snapshot. Every labelled group must
 * have a corresponding general usage group at the shared grain with at least as many requests.
 * Costs are not compared: they can be negative (refunds) and the general rollup stores only each
 * group's net cost, so a labelled request can cost more than its general group.
 * Use the same stored alias on both sides, including blank aliases whose request-level evidence
 * qualifies as manual. The label join already excludes routed requests and classifiers.
 * `built_at` is the transaction start, before any slice was read, so a build that read its slices
 * inside the late-label window never counts as one made after it.
 */
function recordHour(tx: Transaction, hour: string, rows: number, generalBuiltAt: string | null) {
  const dimensions = sql.join(
    GENERAL_DIMENSIONS.map(name => sql.identifier(name)),
    sql`, `
  );
  const groupedSums = sql`${dimensions}, sum(request_count) AS request_count`;
  const joinOn = sql.join(
    GENERAL_DIMENSIONS.map(
      name =>
        sql`general.${sql.identifier(name)} IS NOT DISTINCT FROM labelled.${sql.identifier(name)}`
    ),
    sql` AND `
  );
  return tx.execute<{ matches: boolean }>(sql`
    WITH general_hour AS MATERIALIZED (
      SELECT built_at FROM ${usage_hourly_hours} WHERE hour = ${hour}::timestamptz
        AND built_at = ${generalBuiltAt}::timestamptz
    ), stamp AS (
      SELECT now() AS built_at,
        (SELECT built_at FROM general_hour) AS general_usage_built_at,
        CASE WHEN EXISTS (SELECT 1 FROM general_hour) THEN (
          WITH general AS MATERIALIZED (
            SELECT ${groupedSums} FROM ${usage_hourly}
            WHERE hour = ${hour}::timestamptz
            GROUP BY ${dimensions}
          ), labelled AS MATERIALIZED (
            SELECT ${groupedSums} FROM ${manual_request_label_usage_hourly}
            WHERE hour = ${hour}::timestamptz
            GROUP BY ${dimensions}
          )
          SELECT NOT EXISTS (
            SELECT 1 FROM labelled LEFT JOIN general ON ${joinOn}
            WHERE general.request_count IS NULL
              OR labelled.request_count > general.request_count
          )
        ) ELSE false END AS general_usage_matches
    )
    INSERT INTO ${manual_request_label_usage_hourly_hours}
      (hour, rows, built_at, general_usage_built_at, general_usage_matches)
    SELECT ${hour}::timestamptz, ${rows}::integer, built_at, general_usage_built_at,
      general_usage_matches FROM stamp
    ON CONFLICT (hour) DO UPDATE SET
      rows = excluded.rows,
      built_at = excluded.built_at,
      general_usage_built_at = excluded.general_usage_built_at,
      general_usage_matches = excluded.general_usage_matches
    RETURNING general_usage_matches AS matches
  `);
}

async function setStatementBudget(tx: Transaction, deadline: number) {
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0)
    throw new ManualLabelHourDeadline('Manual label usage hour exceeded its budget');
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${String(Math.min(remaining, STATEMENT_TIMEOUT_MS))}, true)`
  );
}

function parseHour(value: string): number {
  const ms = Date.parse(value);
  if (
    !UTC_HOUR_PATTERN.test(value) ||
    !Number.isFinite(ms) ||
    new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)
  ) {
    throw new Error('Manual label usage requires an explicit, valid UTC hour');
  }
  return ms;
}

/**
 * Replaces a UTC hour of labelled manual usage and its completion marker together, including
 * hours with no labelled rows. Returns the row count and whether the hour passed parity.
 */
export async function rebuildManualRequestLabelUsageHour(
  hour: string,
  { db, deadline = Date.now() + HOUR_BUDGET_MS }: { db: DrizzleDatabase; deadline?: number }
): Promise<{ rows: number; matches: boolean }> {
  const hourMs = parseHour(hour);
  const start = new Date(hourMs).toISOString();
  const endMs = hourMs + HOUR_MS;
  const metadataWindow = { start, end: new Date(endMs).toISOString() };
  return db.transaction(async tx => {
    const checkBudget = () => setStatementBudget(tx, deadline);
    await checkBudget();
    // Taken before reading labels, so an erasure either commits first and its labels are gone,
    // or waits until this hour commits and then deletes the user's rows.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock_shared(hashtext(${ACCOUNT_ERASURE_LOCK_KEY}))`
    );
    await tx.execute(sql`SELECT set_config('work_mem', ${SLICE_WORK_MEM}, true)`);
    await checkBudget();
    const {
      rows: [generalMarker],
    } = await tx.execute<{ builtAt: string }>(sql`
      SELECT built_at::text AS "builtAt" FROM ${usage_hourly_hours}
      WHERE hour = ${start}::timestamptz
    `);
    const grouped = new Map<string, Aggregate>();
    for (let sliceMs = hourMs; sliceMs < endMs; sliceMs += SLICE_MS) {
      await checkBudget();
      const slice = await tx.execute<SliceAggregate>(
        aggregateSlice(
          new Date(sliceMs).toISOString(),
          new Date(sliceMs + SLICE_MS).toISOString(),
          metadataWindow
        )
      );
      mergeSlice(grouped, slice.rows);
    }
    const rows = [...grouped.values()];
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
    // Serializes concurrent rebuilds of the same hour. The key is the hour number since the epoch.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('manual_request_label_usage_hourly'), (extract(epoch FROM ${start}::timestamptz) / 3600)::int)`
    );
    await checkBudget();
    await tx
      .delete(manual_request_label_usage_hourly)
      .where(eq(manual_request_label_usage_hourly.hour, start));
    for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
      await checkBudget();
      await tx.insert(manual_request_label_usage_hourly).values(
        rows
          .slice(offset, offset + INSERT_BATCH_SIZE)
          .map(({ model, requested_model, provider, inference_provider, project, ...row }) => ({
            ...row,
            ...bigintValues(row),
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
    } = await recordHour(tx, start, rows.length, generalMarker?.builtAt ?? null);
    return { rows: rows.length, matches: marker.matches };
  });
}

/** Labels can trail usage by this long, so each hour is rebuilt once after it. */
export const LATE_LABEL_WINDOW_MS = 48 * HOUR_MS;
/** How far back scheduled builds look for hours that need a build. */
export const SCHEDULED_HISTORY_HOURS = 90 * 24;

/**
 * The settled hours in [start, end) that need a build, newest first: hours without a marker,
 * hours whose compared general build was replaced or appeared later, and hours past the late
 * label window whose last build started inside it.
 */
async function pendingHours(
  db: DrizzleDatabase,
  { now, start, end, deadline }: { now: number; start: number; end: number; deadline: number }
) {
  const recorded = await db.transaction(async tx => {
    await setStatementBudget(tx, deadline);
    return tx
      .select({
        hour: manual_request_label_usage_hourly_hours.hour,
        builtAt: manual_request_label_usage_hourly_hours.built_at,
        generalCurrent: sql<boolean>`(${usage_hourly_hours.built_at} IS NULL
          OR ${manual_request_label_usage_hourly_hours.general_usage_built_at} = ${usage_hourly_hours.built_at}) IS TRUE`,
      })
      .from(manual_request_label_usage_hourly_hours)
      .leftJoin(
        usage_hourly_hours,
        eq(usage_hourly_hours.hour, manual_request_label_usage_hourly_hours.hour)
      )
      .where(
        and(
          gte(manual_request_label_usage_hourly_hours.hour, new Date(start).toISOString()),
          lt(manual_request_label_usage_hourly_hours.hour, new Date(end).toISOString())
        )
      );
  });
  const complete = new Set<number>();
  for (const row of recorded) {
    const hourMs = Date.parse(row.hour);
    const finalAt = hourMs + HOUR_MS + LATE_LABEL_WINDOW_MS;
    if (row.generalCurrent && (now < finalAt || Date.parse(row.builtAt) >= finalAt)) {
      complete.add(hourMs);
    }
  }
  const hours: string[] = [];
  for (let hourMs = end - HOUR_MS; hourMs >= start; hourMs -= HOUR_MS) {
    if (!complete.has(hourMs)) hours.push(new Date(hourMs).toISOString());
  }
  return hours;
}

export type ScheduledManualLabelUsageBuild = {
  pending: number;
  built: string[];
  failed: string[];
};

/** Builds `hours` in order until one would start without its minimum budget. */
async function buildHours(db: DrizzleDatabase, hours: string[], deadline: number) {
  const built: string[] = [];
  const failed: string[] = [];
  let attempted = 0;
  for (const hour of hours) {
    if (deadline - Date.now() < MIN_HOUR_START_BUDGET_MS) break;
    attempted++;
    try {
      await rebuildManualRequestLabelUsageHour(hour, {
        db,
        deadline: Math.min(deadline, Date.now() + HOUR_BUDGET_MS),
      });
      built.push(hour);
    } catch {
      failed.push(hour);
      errorExceptInTest(JSON.stringify({ type: 'manual_label_usage_rollup_hour_failed', hour }));
    }
  }
  return { built, failed, attempted };
}

function settledEnd(now: Date) {
  return Math.floor((now.getTime() - USAGE_HOURLY_SETTLE_MS) / HOUR_MS) * HOUR_MS;
}

/**
 * One scheduled pass over the history window, never before routing capture began. Builds
 * pending hours newest first until one would start without its minimum budget. A failed hour
 * stays pending for the next run.
 */
export async function buildScheduledManualRequestLabelUsageHours({
  db,
  now,
  deadline,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
}): Promise<ScheduledManualLabelUsageBuild> {
  const end = settledEnd(now);
  const start = Math.max(
    end - SCHEDULED_HISTORY_HOURS * HOUR_MS,
    Date.parse(AUTO_ROUTING_USAGE_CAPTURE_START)
  );
  const pending =
    end > start ? await pendingHours(db, { now: now.getTime(), start, end, deadline }) : [];
  const { built, failed } = await buildHours(db, pending, deadline);
  logExceptInTest(
    JSON.stringify({
      type: 'manual_label_usage_rollup_run',
      pendingHours: pending.length,
      built,
      failed,
    })
  );
  return { pending: pending.length, built, failed };
}

/** The longest explicit backfill range. */
export const MAX_BACKFILL_HOURS = 30 * 24;

/**
 * Builds the pending hours of an explicit range of at most 30 days of settled hours, newest
 * first, choosing hours as scheduled builds do. `resumeEnd` is the exclusive end to rerun with
 * when hours remain unattempted.
 */
export async function buildManualRequestLabelUsageHours({
  db,
  now,
  deadline,
  window,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
  window: { start: string; end: string };
}) {
  const start = parseHour(window.start);
  const end = parseHour(window.end);
  if (
    start < Date.parse(USAGE_HOURLY_START) ||
    end > settledEnd(now) ||
    end <= start ||
    end - start > MAX_BACKFILL_HOURS * HOUR_MS
  ) {
    throw new Error(
      'Manual label usage backfill requires a range of at most 30 days of settled UTC hours'
    );
  }
  const pending = await pendingHours(db, { now: now.getTime(), start, end, deadline });
  const { built, failed, attempted } = await buildHours(db, pending, deadline);
  const remaining = pending.slice(attempted);
  return {
    built,
    failed,
    remaining,
    resumeEnd:
      remaining.length > 0 ? new Date(Date.parse(remaining[0]) + HOUR_MS).toISOString() : null,
  };
}
