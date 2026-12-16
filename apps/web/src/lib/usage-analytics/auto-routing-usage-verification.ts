import { sql } from 'drizzle-orm';

import {
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
  AUTO_ROUTING_SAVINGS_START,
  AUTO_ROUTING_USAGE_CAPTURE_START,
  IS_AUTO_ANSWER,
  MAX_BACKFILL_DAYS,
  parseRoutingHour,
} from '@/lib/auto-routing-usage-hourly-rollup';
import { isSalesDemoSettings } from '@/lib/organizations/sales-demo-settings';
import { isAutoRoutingUsageCohort } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { usageHourlyRequestSource } from '@/lib/usage-analytics/request-source';
import {
  HOUR_BUDGET_MS,
  HOUR_SETTLE_MS,
  MIN_HOUR_START_BUDGET_MS,
  SLICE_MS,
  SLICE_WORK_MEM,
} from '@/lib/usage-hourly-rollup';

const HOUR_MS = 60 * 60 * 1000;
// The routing writer's per-statement limit.
const STATEMENT_TIMEOUT_MS = 60_000;
const SAVINGS_MEASURES = ['auto_answer_count', 'auto_answer_cost_microdollars'] as const;
const MEASURES = ['request_count', 'cost_microdollars', ...SAVINGS_MEASURES] as const;

type Totals = Record<(typeof MEASURES)[number], bigint>;
type Transaction = Parameters<Parameters<DrizzleDatabase['transaction']>[0]>[0];

export type HourStatus = 'match' | 'mismatch' | 'missing' | 'stale' | 'empty_verified';

/** Bigint values as decimal strings. `difference` is actual minus expected; null when nothing was built. */
type ComparedMeasure = {
  measure: (typeof MEASURES)[number] | 'rows';
  expected: string;
  actual: string | null;
  difference: string | null;
};

type NotApplicableMeasure = {
  measure: (typeof SAVINGS_MEASURES)[number];
  expected: null;
  actual: null;
  difference: null;
  status: 'not_applicable';
};

export type MeasureCheck = ComparedMeasure | NotApplicableMeasure;

export type HourVerification = {
  hour: string;
  status: HourStatus;
  /** Informational: whether the hour's task labels passed against the current general build. */
  taskCoverage: boolean | null;
  measures: MeasureCheck[];
};

/**
 * Why a run stopped with hours left: `run_budget` when too little run budget remained to start the
 * next hour, `hour_timeout` when an hour ran out of its time budget or hit the statement timeout.
 */
export type VerificationStopReason = 'run_budget' | 'hour_timeout';

class VerificationDeadline extends Error {}

function isTimedOut(error: unknown): boolean {
  if (error instanceof VerificationDeadline) return true;
  // Drizzle wraps SQL errors with the statement and its parameters. Inspect only the code.
  let current = error;
  while (current instanceof Error) {
    if ('code' in current && current.code === '57014') return true;
    current = current.cause;
  }
  return false;
}

async function setStatementBudget(tx: Transaction, deadline: number) {
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0)
    throw new VerificationDeadline('Routing usage verification exceeded its budget');
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${String(Math.min(remaining, STATEMENT_TIMEOUT_MS))}, true)`
  );
}

// The routing writer's population, written separately so the check stays independent of it.
function sourceSliceTotals(
  start: string,
  end: string,
  metadataWindow: { start: string; end: string }
) {
  return sql`
    SELECT COUNT(*)::text AS request_count,
      COALESCE(SUM(r.cost_microdollars), 0)::text AS cost_microdollars,
      COUNT(*) FILTER (WHERE ${IS_AUTO_ANSWER})::text AS auto_answer_count,
      COALESCE(SUM(r.cost_microdollars) FILTER (WHERE ${IS_AUTO_ANSWER}), 0)::text
        AS auto_answer_cost_microdollars
    FROM (${usageHourlyRequestSource(start, end, metadataWindow)}) AS r
    LEFT JOIN kilocode_users u ON u.id = r.kilo_user_id
    LEFT JOIN organizations o ON o.id = r.organization_id
    WHERE ${isAutoRoutingUsageCohort(sql`r.auto_model_id`, sql`r.is_classifier`)}
      AND (r.organization_id IS NULL OR o.organization_numeric_id IS NOT NULL)
      AND NOT ${isSalesDemoSettings(sql`o.settings`)}
  `;
}

function check(
  measure: MeasureCheck['measure'],
  expected: bigint,
  actual: bigint | null
): ComparedMeasure {
  return {
    measure,
    expected: expected.toString(),
    actual: actual === null ? null : actual.toString(),
    difference: actual === null ? null : (actual - expected).toString(),
  };
}

async function verifyHour(db: DrizzleDatabase, hour: string, deadline: number) {
  const hourMs = Date.parse(hour);
  const metadataWindow = { start: hour, end: new Date(hourMs + HOUR_MS).toISOString() };
  return db.transaction(async tx => {
    // One snapshot for the marker, the summary rows and the source; a write fails.
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    await tx.execute(sql`SELECT set_config('work_mem', ${SLICE_WORK_MEM}, true)`);
    await setStatementBudget(tx, deadline);
    const {
      rows: [summary],
    } = await tx.execute<{
      rows: number | null;
      present: number;
      request_count: string;
      cost_microdollars: string;
      task_coverage: boolean | null;
      build_version: number | null;
      auto_answer_count: string;
      auto_answer_cost_microdollars: string;
    }>(sql`
      SELECT m.rows, m.build_version, s.*,
        CASE WHEN m.hour IS NOT NULL THEN
          (m.general_usage_built_at = g.built_at AND m.general_usage_matches) IS TRUE
        END AS task_coverage
      FROM (
        SELECT COUNT(*)::integer AS present,
          COALESCE(SUM(request_count), 0)::text AS request_count,
          COALESCE(SUM(cost_microdollars), 0)::text AS cost_microdollars,
          COALESCE(SUM(auto_answer_count), 0)::text AS auto_answer_count,
          COALESCE(SUM(auto_answer_cost_microdollars), 0)::text AS auto_answer_cost_microdollars
        FROM ${auto_routing_usage_hourly} WHERE hour = ${hour}::timestamptz
      ) AS s
      LEFT JOIN ${auto_routing_usage_hourly_hours} m ON m.hour = ${hour}::timestamptz
      LEFT JOIN ${usage_hourly_hours} g ON g.hour = m.hour
    `);
    const expected: Totals = {
      request_count: BigInt(0),
      cost_microdollars: BigInt(0),
      auto_answer_count: BigInt(0),
      auto_answer_cost_microdollars: BigInt(0),
    };
    for (let sliceMs = hourMs; sliceMs < hourMs + HOUR_MS; sliceMs += SLICE_MS) {
      await setStatementBudget(tx, deadline);
      const {
        rows: [slice],
      } = await tx.execute<Record<keyof Totals, string>>(
        sourceSliceTotals(
          new Date(sliceMs).toISOString(),
          new Date(sliceMs + SLICE_MS).toISOString(),
          metadataWindow
        )
      );
      for (const measure of MEASURES) expected[measure] += BigInt(slice[measure]);
    }
    const built = summary.rows !== null;
    const savingsApplicable = hourMs >= Date.parse(AUTO_ROUTING_SAVINGS_START);
    const measures = MEASURES.map((measure): MeasureCheck => {
      if (
        !savingsApplicable &&
        (measure === 'auto_answer_count' || measure === 'auto_answer_cost_microdollars')
      ) {
        return {
          measure,
          expected: null,
          actual: null,
          difference: null,
          status: 'not_applicable',
        };
      }
      return check(measure, expected[measure], built ? BigInt(summary[measure]) : null);
    });
    // The marker's recorded row count is the expectation for the summary rows present.
    if (built) measures.push(check('rows', BigInt(summary.rows ?? 0), BigInt(summary.present)));

    let status: HourStatus;
    if (!built) {
      status = 'missing';
    } else if (
      savingsApplicable &&
      summary.build_version !== null &&
      summary.build_version < AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION
    ) {
      status = 'stale';
    } else if (measures.some(m => m.difference !== null && m.difference !== '0')) {
      status = 'mismatch';
    } else {
      status = expected.request_count === BigInt(0) ? 'empty_verified' : 'match';
    }
    return { hour, status, taskCoverage: summary.task_coverage, measures };
  });
}

/**
 * Read-only check of settled routing summary hours in `[start, end)` against raw usage, newest
 * first. Hours not started within the run budget, and an hour that runs out of time, are returned
 * in `remaining`, with the cause in `stopReason`.
 */
export async function verifyAutoRoutingUsageHours({
  db,
  now,
  deadline,
  start,
  end,
}: {
  db: DrizzleDatabase;
  now: Date;
  deadline: number;
  start: string;
  end: string;
}) {
  const startMs = parseRoutingHour(start);
  const endMs = parseRoutingHour(end);
  const latestEnd = Math.floor((now.getTime() - HOUR_SETTLE_MS) / HOUR_MS) * HOUR_MS;
  if (
    startMs < Date.parse(AUTO_ROUTING_USAGE_CAPTURE_START) ||
    endMs > latestEnd ||
    endMs <= startMs ||
    endMs - startMs > MAX_BACKFILL_DAYS * 24 * HOUR_MS
  ) {
    throw new Error(
      `Routing usage verification requires at most ${MAX_BACKFILL_DAYS} days of settled UTC hours from ${AUTO_ROUTING_USAGE_CAPTURE_START}`
    );
  }
  const pending: string[] = [];
  for (let ms = endMs - HOUR_MS; ms >= startMs; ms -= HOUR_MS) {
    pending.push(new Date(ms).toISOString());
  }
  const hours: HourVerification[] = [];
  let stopReason: VerificationStopReason | null = null;
  for (const hour of pending) {
    if (deadline - Date.now() < MIN_HOUR_START_BUDGET_MS) {
      stopReason = 'run_budget';
      break;
    }
    try {
      hours.push(await verifyHour(db, hour, Math.min(deadline, Date.now() + HOUR_BUDGET_MS)));
    } catch (error) {
      // An hour that runs out of time counts as unattempted, so the run resumes from it.
      if (!isTimedOut(error)) throw error;
      stopReason = 'hour_timeout';
      break;
    }
  }
  const remaining = pending.slice(hours.length);
  return {
    hours,
    remaining,
    resumeEnd:
      remaining.length > 0 ? new Date(Date.parse(remaining[0]) + HOUR_MS).toISOString() : null,
    stopReason,
  };
}
