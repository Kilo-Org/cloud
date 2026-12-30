import { sql, type SQL } from 'drizzle-orm';

import type { TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import { SUBTYPES_BY_TASK_TYPE } from '@kilocode/auto-routing-contracts';
import { auto_model, auto_routing_usage_hourly, mode, usage_model } from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES } from '@kilocode/usage-contracts';
import type { DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import {
  AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
  autoRoutingSavingsStart,
} from '@/lib/auto-routing-usage-hourly-rollup';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { getAutoRoutingUsageCoverage } from '@/lib/usage-analytics/coverage';
import type { HourWindow, UsageRowSource, UsageSource } from '@/lib/usage-analytics/query';
import { toSafeNumber } from '@/lib/usage-analytics/read';
import { verifiedRoutingHoursSql } from './task-row-source';
import type { SavingsAnswerRow, SavingsDayCoverage } from './savings-estimate';
import type { ClassifierChargeRow } from './savings-period';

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

/**
 * A dimension a savings read can also group answers by: the agent mode, or the
 * raw served model id (`model_id`), which for Auto rows is the model Usage reports.
 */
export type SavingsSplit = 'mode' | 'servedModel';

const SPLIT_LABELS: Record<SavingsSplit, { label: SQL; join: SQL }> = {
  mode: {
    label: sql`sd.mode`,
    join: sql`LEFT JOIN ${mode} sd ON sd.mode_id = u.mode_id`,
  },
  servedModel: {
    label: sql`sd.usage_model`,
    join: sql`LEFT JOIN ${usage_model} sd ON sd.usage_model_id = u.model_id`,
  },
};

/**
 * Confirmed Auto answers per UTC day, subtask code and alias of a
 * `savingsRowSource`, and per value of `split` as a `label` column, null when
 * the row has none.
 */
export function savingsAnswersSql(source: UsageSource, split?: SavingsSplit): SQL {
  // Without a split the statement is unchanged, byte for byte.
  const splitLabel = split ? SPLIT_LABELS[split] : null;
  const label = splitLabel
    ? sql`
      ${splitLabel.label} AS label,`
    : sql``;
  const join = splitLabel
    ? sql`
    ${splitLabel.join}`
    : sql``;
  const groups = splitLabel ? sql`, 4` : sql``;
  return sql`
    SELECT
      to_char(u.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
      u.subtask_type,
      am.auto_model,${label}
      SUM(u.auto_answer_count)::bigint AS answer_count,
      SUM(u.auto_answer_cost_microdollars)::bigint AS answer_cost_microdollars
    FROM ${source.from}
    LEFT JOIN ${auto_model} am ON am.auto_model_id = u.auto_model_id${join}
    WHERE u.auto_answer_count > 0
    GROUP BY 1, 2, 3${groups}
    ORDER BY 1, 2, 3${groups}`;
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

const IS_CLASSIFIER = sql`u.model_id = (
  SELECT ${usage_model.usage_model_id} FROM ${usage_model}
  WHERE ${usage_model.usage_model} = ${ROUTING_CLASSIFIER_MODEL}
)`;

/**
 * Classifier charges per alias of a `savingsRowSource`: the billed cost of rows whose served model
 * is the routing classifier, with the part of it missing a task or subtask label.
 */
export function savingsClassifierChargesSql(source: UsageSource): SQL {
  return sql`
    SELECT
      am.auto_model,
      SUM(u.cost_microdollars)::bigint AS charges_microdollars,
      COALESCE(
        SUM(u.cost_microdollars) FILTER (WHERE u.task_type IS NULL OR u.subtask_type IS NULL),
        0
      )::bigint AS unlabelled_charges_microdollars
    FROM ${source.from}
    LEFT JOIN ${auto_model} am ON am.auto_model_id = u.auto_model_id
    WHERE ${IS_CLASSIFIER}
    GROUP BY 1`;
}

function toClassifierChargeRows(rows: readonly Record<string, unknown>[]): ClassifierChargeRow[] {
  return rows.map(row => ({
    autoModel: typeof row.auto_model === 'string' ? row.auto_model : null,
    chargesMicrodollars: toSafeNumber(row.charges_microdollars),
    unlabelledChargesMicrodollars: toSafeNumber(row.unlabelled_charges_microdollars),
  }));
}

/** A savings answer row, with the value of the read's split when it has one. */
export type SplitAnswerRow = SavingsAnswerRow & { value?: string | null };

/** The covered hours of `window` per UTC day, as `day` and `hours` columns. */
function coveredHoursSql(window: HourWindow, savingsStart: string | null): SQL | null {
  const hours = savingsHoursSql(window, savingsStart);
  if (!hours) return null;
  return sql`
    SELECT to_char(h.hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, COUNT(*)::integer AS hours
    FROM (${hours}) h
    GROUP BY 1`;
}

/** One coverage entry per UTC day of `window`, from the covered hours per day. */
function dayCoverage(window: HourWindow, covered: ReadonlyMap<string, number>) {
  const days: SavingsDayCoverage[] = [];
  for (let hour = Date.parse(window.start); hour < Date.parse(window.end); hour += HOUR_MS) {
    const day = new Date(hour).toISOString().slice(0, 10);
    const last = days.at(-1);
    if (last?.day === day) last.expectedHours += 1;
    else days.push({ day, coveredHours: covered.get(day) ?? 0, expectedHours: 1 });
  }
  return days;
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
  const statement = coveredHoursSql(window, savingsStart);
  if (statement) {
    const result = await database.execute<{ day: string; hours: number }>(statement);
    for (const row of result.rows) covered.set(row.day, row.hours);
  }
  return dayCoverage(window, covered);
}

/**
 * One statement that reads the confirmed answers of a `savingsRowSource`, as
 * `savingsAnswersSql`, and the hour coverage of `window`, as
 * `readSavingsCoverage`. A statement reads one snapshot, so an hour that
 * enters or leaves `verifiedRoutingHoursSql` while it runs is counted in the
 * coverage exactly when its answers are read.
 *
 * With `classifierCharges`, the same statement also reads the classifier
 * charges, as `savingsClassifierChargesSql`, so they cover the same hours.
 *
 * `statement` is passed to `queryUsage`. `result` splits its rows, and returns
 * null when the statement never ran, which is how `queryUsage` reads a scope
 * that matches nothing. With `split`, each answer row also carries its `value`.
 */
export function savingsRead(
  window: HourWindow,
  savingsStart: string | null,
  { split, classifierCharges = false }: { split?: SavingsSplit; classifierCharges?: boolean } = {}
) {
  let ran = false;
  return {
    statement(source: UsageSource): SQL {
      ran = true;
      const coverage = coveredHoursSql(window, savingsStart);
      const rows = classifierCharges ? { ...source, from: sql`savings_rows u` } : source;
      const chargeColumns = classifierCharges
        ? sql`, NULL::bigint AS charges_microdollars, NULL::bigint AS unlabelled_charges_microdollars`
        : sql``;
      const chargeNulls = classifierCharges ? sql`, NULL, NULL` : sql``;
      const charges = classifierCharges
        ? sql`
        UNION ALL
        SELECT 'classifier', NULL, NULL, k.auto_model,${split ? sql` NULL,` : sql``} NULL, NULL, NULL,
          k.charges_microdollars, k.unlabelled_charges_microdollars
        FROM (${savingsClassifierChargesSql(rows)}) k`
        : sql``;
      const statement = sql`
        SELECT 'answer' AS kind, a.day, a.subtask_type, a.auto_model,${split ? sql` a.label,` : sql``}
          a.answer_count, a.answer_cost_microdollars, NULL::integer AS covered_hours${chargeColumns}
        FROM (${savingsAnswersSql(rows, split)}) a
        ${
          coverage
            ? sql`UNION ALL
        SELECT 'coverage', c.day, NULL, NULL,${split ? sql` NULL,` : sql``} NULL, NULL, c.hours${chargeNulls}
        FROM (${coverage}) c`
            : sql``
        }${charges}
        ORDER BY 1, 2, 3, 4`;
      if (!classifierCharges) return statement;

      // Share one scoped scan across both aggregates. Coverage still counts verified hours
      // independently, including hours with no matching usage.
      return sql`WITH savings_rows AS MATERIALIZED (
        SELECT u.hour, u.task_type, u.subtask_type, u.auto_model_id, u.model_id, u.mode_id,
          u.auto_answer_count, u.auto_answer_cost_microdollars, u.cost_microdollars
        FROM ${source.from}
        WHERE u.auto_answer_count > 0 OR ${IS_CLASSIFIER}
      )${statement}`;
    },
    result(rows: readonly Record<string, unknown>[]): {
      answers: SplitAnswerRow[];
      coverage: SavingsDayCoverage[];
      classifierCharges: ClassifierChargeRow[];
    } | null {
      if (!ran) return null;
      const covered = new Map<string, number>();
      for (const row of rows) {
        if (row.kind === 'coverage') covered.set(String(row.day), toSafeNumber(row.covered_hours));
      }
      const answerRows = rows.filter(row => row.kind === 'answer');
      const answers = toSavingsAnswerRows(answerRows);
      return {
        answers: split
          ? answers.map((answer, index) => {
              const label = answerRows[index]?.label;
              return { ...answer, value: typeof label === 'string' ? label : null };
            })
          : answers,
        coverage: dayCoverage(window, covered),
        classifierCharges: toClassifierChargeRows(rows.filter(row => row.kind === 'classifier')),
      };
    },
  };
}
