import { sql, type SQL } from 'drizzle-orm';

import type { TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import { SUBTYPES_BY_TASK_TYPE } from '@kilocode/auto-routing-contracts';
import { auto_model, auto_routing_usage_hourly } from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES } from '@kilocode/usage-contracts';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
  autoRoutingSavingsStart,
} from '@/lib/auto-routing-usage-hourly-rollup';
import { getAutoRoutingUsageCoverage } from '@/lib/usage-analytics/coverage';
import type { HourWindow, UsageRowSource, UsageSource } from '@/lib/usage-analytics/query';
import { toSafeNumber } from '@/lib/usage-analytics/read';
import { verifiedRoutingHoursSql } from './task-row-source';
import type { SavingsAnswerRow, SavingsDayCoverage } from './savings-estimate';

const HOUR_MS = 3_600_000;

// Subtask names are unique across task types, so a subtask code alone gives its route key.
const ROUTE_KEY_BY_SUBTASK_CODE = new Map<number, TaxonomyRouteKey>(
  Object.entries(SUBTYPES_BY_TASK_TYPE).flatMap(([taskType, subtasks]) =>
    subtasks.map(subtask => [
      SUBTASK_TYPE_CODES[subtask],
      `${taskType}/${subtask}` as TaxonomyRouteKey,
    ])
  )
);

/** Where savings reads start, from `autoRoutingSavingsStart`; null when nothing is covered. */
export async function readSavingsStart(): Promise<string | null> {
  return autoRoutingSavingsStart(await getAutoRoutingUsageCoverage());
}

/** The hours of `window` at or after `savingsStart` whose savings measures can be read. */
function savingsHoursSql(window: HourWindow, savingsStart: string | null): SQL | null {
  if (savingsStart === null) return null;
  const start = Date.parse(savingsStart) > Date.parse(window.start) ? savingsStart : window.start;
  if (Date.parse(start) >= Date.parse(window.end)) return null;
  return verifiedRoutingHoursSql(start, window.end, AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION);
}

/**
 * A row source over the savings measures of `auto_routing_usage_hourly`, for
 * reads that group by hour. Only hours from `savingsStart` on that
 * `verifiedRoutingHoursSql` returns are read: hours whose routing build passed
 * its comparison against the hour's current general build, and whose build
 * version is `AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION` or later. Hours built
 * before the measures hold zero in them, so they are left out rather than read
 * as zero. Live hours have no measures and are not read either.
 *
 * Every branch applies the read's scope and dimension `conditions`, as
 * `taskRowSource` does.
 */
export function savingsRowSource(savingsStart: string | null): UsageRowSource {
  return (rows, conditions) => {
    const branches = rows.rollup.flatMap(segment => {
      if (segment.table !== 'usage_hourly') {
        throw new Error('Savings measures are read from usage_hourly only');
      }
      const hours = savingsHoursSql(segment, savingsStart);
      if (!hours) return [];
      return [
        sql`SELECT u.* FROM ${auto_routing_usage_hourly} u
          WHERE u.hour >= ${segment.start}::timestamptz
            AND u.hour < ${segment.end}::timestamptz
            AND ${sql.join([...conditions('rollup'), sql`u.hour IN (${hours})`], sql` AND `)}`,
      ];
    });
    const from =
      branches.length === 0
        ? sql`(SELECT u.* FROM ${auto_routing_usage_hourly} u WHERE false) u`
        : sql`(${sql.join(branches, sql` UNION ALL `)}) u`;
    return { mode: 'rollup', from };
  };
}

/** Confirmed Auto answers per UTC day, subtask code and alias of a `savingsRowSource`. */
export function savingsAnswersSql(source: UsageSource): SQL {
  return sql`
    SELECT
      to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      u.subtask_type,
      am.auto_model,
      SUM(u.auto_answer_count)::bigint AS answer_count,
      SUM(u.auto_answer_cost_microdollars)::bigint AS answer_cost_microdollars
    FROM ${source.from}
    LEFT JOIN ${auto_model} am ON am.auto_model_id = u.auto_model_id
    WHERE u.auto_answer_count > 0
    GROUP BY 1, 2, 3
    ORDER BY 1, 2, 3`;
}

/** Rows of `savingsAnswersSql`. An unrecognized subtask code reads as unknown. */
export function toSavingsAnswerRows(rows: readonly Record<string, unknown>[]): SavingsAnswerRow[] {
  return rows.map(row => ({
    day: String(row.day),
    subtask:
      row.subtask_type === null
        ? null
        : (ROUTE_KEY_BY_SUBTASK_CODE.get(Number(row.subtask_type)) ?? null),
    autoModel: typeof row.auto_model === 'string' ? row.auto_model : null,
    answerCount: toSafeNumber(row.answer_count),
    answerCostMicrodollars: toSafeNumber(row.answer_cost_microdollars),
  }));
}

/**
 * Hour coverage per UTC day of `window`: `expectedHours` counts the window's
 * hours in the day and `coveredHours` those a `savingsRowSource` reads. Hours
 * are counted whatever the scope. Pass a window that ends at the last built
 * hour, so that today's expected hours are the settled ones.
 */
export async function readSavingsCoverage(
  database: Pick<DrizzleDatabase, 'execute'>,
  window: HourWindow,
  savingsStart: string | null
): Promise<SavingsDayCoverage[]> {
  const covered = new Map<string, number>();
  const hours = savingsHoursSql(window, savingsStart);
  if (hours) {
    const result = await database.execute<{ day: string; hours: number }>(sql`
      SELECT to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COUNT(*)::integer AS hours
      FROM (${hours}) h
      GROUP BY 1`);
    for (const row of result.rows) covered.set(row.day, row.hours);
  }
  const days: SavingsDayCoverage[] = [];
  for (let hour = Date.parse(window.start); hour < Date.parse(window.end); hour += HOUR_MS) {
    const day = new Date(hour).toISOString().slice(0, 10);
    const last = days.at(-1);
    if (last?.day === day) last.expectedHours += 1;
    else days.push({ day, coveredHours: covered.get(day) ?? 0, expectedHours: 1 });
  }
  return days;
}
