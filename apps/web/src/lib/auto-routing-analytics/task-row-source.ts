import { sql, type SQL } from 'drizzle-orm';

import {
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  usage_hourly_hours,
} from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import {
  USAGE_DIMENSIONS,
  usageSourceSql,
  type RollupSegment,
  type UsageDimension,
  type UsageDimensionRegistry,
  type UsageRowSource,
  type UsageSource,
} from '@/lib/usage-analytics/query';
import { isAutoRoutingUsageRollupRow } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import type { AutoRoutingBreakdownDimension } from '@/routers/auto-routing-analytics-schemas';

// The columns of `usageSourceSql`, in its order, then the task columns. Every
// branch selects them by name in this order, so a union never pairs columns by
// position alone.
const ROLLUP_COLUMN_NAMES = [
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
  'is_user_byok',
  'is_free',
  'input_tokens',
  'output_tokens',
  'cache_write_tokens',
  'cache_hit_tokens',
  'cost_microdollars',
  'market_cost_microdollars',
  'latency_ms_sum',
  'generation_time_ms_sum',
  'request_count',
  'error_count',
  'cancelled_count',
  'latency_count',
  'generation_time_count',
] as const;
const LIVE_TEXT_COLUMN_NAMES = [
  'model',
  'requested_model',
  'provider',
  'inference_provider',
  'project',
] as const;
const USAGE_COLUMN_NAMES = ['hour', ...ROLLUP_COLUMN_NAMES, ...LIVE_TEXT_COLUMN_NAMES];

const USAGE_COLUMNS = sql.raw(USAGE_COLUMN_NAMES.map(column => `u.${column}`).join(', '));
const UNKNOWN_TASK_COLUMNS = sql`NULL::smallint AS task_type, NULL::smallint AS subtask_type`;

// The routing rollup has no free or BYOK flags, which only the general summary
// reads, and no live text.
const ROUTING_COLUMNS = sql.raw(
  [
    ...USAGE_COLUMN_NAMES.map(column => {
      if (column === 'is_user_byok' || column === 'is_free') return `NULL::boolean AS ${column}`;
      if ((LIVE_TEXT_COLUMN_NAMES as readonly string[]).includes(column)) {
        return `NULL::text AS ${column}`;
      }
      return `r.${column}`;
    }),
    'r.task_type',
    'r.subtask_type',
  ].join(', ')
);

/**
 * The hours, from `start` and before `end` when given, whose routing build's
 * comparison passed against the current general build of the hour. A missing
 * marker, a failed comparison, or a general rebuild since the comparison
 * leaves an hour out until the routing hour is checked again.
 */
export function verifiedRoutingHoursSql(start: string, end: string | null): SQL {
  return sql`SELECT rh.hour
    FROM ${auto_routing_usage_hourly_hours} rh
    JOIN ${usage_hourly_hours} gh ON gh.hour = rh.hour
    WHERE rh.hour >= ${start}::timestamptz
      ${end === null ? sql`` : sql`AND rh.hour < ${end}::timestamptz`}
      AND rh.general_usage_matches
      AND rh.general_usage_built_at = gh.built_at`;
}

/**
 * Whether `u.hour` reads task labels from `auto_routing_usage_hourly`, and only
 * the general usage outside the routing cohort from `usage_hourly`. Otherwise
 * all of the hour's general usage is read under `unknown` labels. Both branches
 * evaluate this on the same `u.hour`, so each hour's usage is read from exactly
 * one source and totals match general usage either way.
 *
 * The hour must be verified (`verifiedRoutingHoursSql`). The hours are an
 * uncorrelated set bounded by the segment, built once and hashed, rather than
 * a lookup per row.
 */
export function compatibleRoutingHourSql(segment: RollupSegment): SQL {
  return sql`u.hour IN (${verifiedRoutingHoursSql(segment.start, segment.end)})`;
}

function withUnknownTasks(source: UsageSource): SQL {
  return sql`SELECT ${USAGE_COLUMNS}, ${UNKNOWN_TASK_COLUMNS} FROM ${source.from}`;
}

/**
 * One `usage_hourly` run with task labels: general usage without the routing
 * cohort of compatible hours, under `unknown`, and the routing rows of those
 * hours with their labels.
 */
function taskSegmentSql(segment: RollupSegment, conditions: SQL[]): SQL {
  if (segment.table !== 'usage_hourly') {
    throw new Error('Task labels are read from usage_hourly only');
  }
  const compatible = compatibleRoutingHourSql(segment);
  const general = usageSourceSql({ rollup: [segment], live: null }, () => [
    ...conditions,
    sql`NOT (${isAutoRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)} AND ${compatible})`,
  ]);
  return sql`${withUnknownTasks(general)}
    UNION ALL
    SELECT u.*
    FROM (SELECT ${ROUTING_COLUMNS} FROM ${auto_routing_usage_hourly} r) u
    WHERE u.hour >= ${segment.start}::timestamptz
      AND u.hour < ${segment.end}::timestamptz
      AND ${sql.join([...conditions, compatible], sql` AND `)}`;
}

/**
 * The row source of Auto routing analytics: the rows of `usageSourceSql`,
 * with `task_type` and `subtask_type` columns. Built hours read the routing
 * rollup where `compatibleRoutingHourSql` holds. Live usage has no labels.
 *
 * Every branch, the routing rows, the general complement and the live rows,
 * applies the read's scope and dimension `conditions`, which is what keeps a
 * read within its authorized scope. The general and live branches are built by
 * `usageSourceSql`; the routing branch adds them itself.
 *
 * Reads must group by hour (`groupsByHour`), so the plan holds no
 * `usage_daily` runs: labels are checked per hour.
 *
 * Relies on the routing rollup keeping a deleted user's `user_numeric_id`, as
 * `usage_hourly` does (AISAGE-1556). Routing hours built before that change
 * carry a NULL user for deleted users under a matching marker, so
 * organization-wide reads and user filters drop that usage and totals no
 * longer match Usage reads. Those hours must be rebuilt.
 */
export const taskRowSource: UsageRowSource = (rows, conditions) => {
  const branches = rows.rollup.map(segment => taskSegmentSql(segment, conditions('rollup')));
  if (rows.live) {
    branches.push(withUnknownTasks(usageSourceSql({ rollup: [], live: rows.live }, conditions)));
  }
  if (branches.length === 0) throw new Error('A usage read needs at least one row source');
  const mode = !rows.live ? 'rollup' : rows.rollup.length === 0 ? 'live' : 'mixed';
  return { mode, from: sql`(${sql.join(branches, sql` UNION ALL `)}) u` };
};

/**
 * A dimension labelled from persisted taxonomy codes. A missing or
 * unrecognized code reads as `unknown`.
 */
function codedDimension(idColumn: string, codes: Readonly<Record<string, number>>): UsageDimension {
  const values = Object.entries(codes).map(([label, code]) => {
    if (!/^[a-z_]+$/.test(label) || !Number.isInteger(code)) {
      throw new Error(`Invalid taxonomy entry ${label}: ${code}`);
    }
    return `(${code}, '${label}')`;
  });
  return {
    idColumn,
    table: `(VALUES ${values.join(', ')})`,
    tableId: 'column1',
    tableValue: 'column2',
    placeholder: 'unknown',
  };
}

/** The Usage Analytics dimensions plus the task labels of `taskRowSource`. */
export const AUTO_ROUTING_DIMENSIONS = {
  ...USAGE_DIMENSIONS,
  taskType: codedDimension('task_type', TASK_TYPE_CODES),
  subtaskType: codedDimension('subtask_type', SUBTASK_TYPE_CODES),
} satisfies UsageDimensionRegistry<AutoRoutingBreakdownDimension>;
