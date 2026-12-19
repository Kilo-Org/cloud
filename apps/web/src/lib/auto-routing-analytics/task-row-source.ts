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
import {
  UNKNOWN_TASK_LABEL,
  type AutoRoutingBreakdownDimension,
  type AutoRoutingFilters,
} from '@/routers/auto-routing-analytics-schemas';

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
 * leaves an hour out until the routing hour is checked again. With
 * `minBuildVersion`, only hours built at that version or later count.
 */
export function verifiedRoutingHoursSql(
  start: string,
  end: string | null,
  minBuildVersion?: number
): SQL {
  const minVersion =
    minBuildVersion === undefined
      ? sql``
      : sql`
      AND rh.build_version >= ${minBuildVersion}::integer`;
  return sql`SELECT rh.hour
    FROM ${auto_routing_usage_hourly_hours} rh
    JOIN ${usage_hourly_hours} gh ON gh.hour = rh.hour
    WHERE rh.hour >= ${start}::timestamptz
      ${end === null ? sql`` : sql`AND rh.hour < ${end}::timestamptz`}
      AND rh.general_usage_matches
      AND rh.general_usage_built_at = gh.built_at${minVersion}`;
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

type TaskFilters = {
  readonly [
    Key in 'taskTypes' | 'subtaskTypes' | 'excludedTaskTypes' | 'excludedSubtaskTypes'
  ]?: Readonly<AutoRoutingFilters[Key]>;
};

const TASK_FILTERS = [
  ['taskTypes', 'excludedTaskTypes'],
  ['subtaskTypes', 'excludedSubtaskTypes'],
] as const satisfies readonly (readonly [keyof TaskFilters, keyof TaskFilters])[];

/**
 * Whether the task filters leave out usage read as `unknown`: an include list
 * without `unknown`, or an exclude list with it. The general and live branches
 * have only `unknown` labels, so such filters leave them out entirely.
 */
export function taskFiltersDropUnknown(filters: TaskFilters): boolean {
  return TASK_FILTERS.some(([includeKey, excludeKey]) => {
    const include = filters[includeKey] ?? [];
    const exclude = filters[excludeKey] ?? [];
    return (
      (include.length > 0 && !include.includes(UNKNOWN_TASK_LABEL)) ||
      exclude.includes(UNKNOWN_TASK_LABEL)
    );
  });
}

/** Whether the read has any task or subtask filter. */
export function hasTaskFilters(filters: TaskFilters): boolean {
  return TASK_FILTERS.some(keys => keys.some(key => (filters[key]?.length ?? 0) > 0));
}

const TASK_DIMENSIONS: ReadonlySet<AutoRoutingBreakdownDimension> = new Set([
  'taskType',
  'subtaskType',
]);

/**
 * Whether a read needs task and subtask labels: it breaks down by a task
 * dimension or narrows by a non-empty task or subtask filter. Only such reads
 * read `taskRowSource`, whose labels are checked per hour.
 */
export function usesTaskLabels(
  dimensions: readonly (AutoRoutingBreakdownDimension | undefined)[],
  filters: TaskFilters
): boolean {
  return (
    hasTaskFilters(filters) ||
    dimensions.some(dimension => dimension !== undefined && TASK_DIMENSIONS.has(dimension))
  );
}

/**
 * Whether a routing row's `column` reads as one of `labels`, never NULL.
 * `unknown` matches a NULL or unrecognized code, as `codedDimension` labels
 * them. Codes come from the taxonomy, never from request text.
 */
function codeMatchSql(
  column: SQL,
  labels: readonly string[],
  codes: Readonly<Record<string, number>>
): SQL {
  const known = [
    ...new Set(labels.flatMap(label => (Object.hasOwn(codes, label) ? [codes[label]] : []))),
  ];
  const parts: SQL[] = [];
  if (known.length > 0) parts.push(sql`${column} = ANY(${sql.param(known)}::smallint[])`);
  if (labels.includes(UNKNOWN_TASK_LABEL)) {
    parts.push(
      sql`(${column} IS NULL OR NOT (${column} = ANY(${sql.param(Object.values(codes))}::smallint[])))`
    );
  }
  if (parts.length === 0) return sql`false`;
  return sql`COALESCE(${sql.join(parts, sql` OR `)}, false)`;
}

/** The routing-branch conditions of one coded column's include and exclude lists. */
function codeListSql(
  column: SQL,
  include: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
  codes: Readonly<Record<string, number>>
): SQL[] {
  const conditions: SQL[] = [];
  if (include && include.length > 0) conditions.push(codeMatchSql(column, include, codes));
  if (exclude && exclude.length > 0) {
    conditions.push(sql`NOT (${codeMatchSql(column, exclude, codes)})`);
  }
  return conditions;
}

/**
 * One `usage_hourly` run with task labels: general usage without the routing
 * cohort of compatible hours, under `unknown`, and the routing rows of those
 * hours with their labels. `routing` narrows the routing rows and `unlabelled`
 * the general rows.
 */
function taskSegmentSql(
  segment: RollupSegment,
  conditions: SQL[],
  filters: { routing: SQL[]; unlabelled: SQL[] }
): SQL {
  if (segment.table !== 'usage_hourly') {
    throw new Error('Task labels are read from usage_hourly only');
  }
  const compatible = compatibleRoutingHourSql(segment);
  const general = usageSourceSql({ rollup: [segment], live: null }, () => [
    ...conditions,
    sql`NOT (${isAutoRoutingUsageRollupRow(sql`u.auto_model_id`, sql`u.model_id`)} AND ${compatible})`,
    ...filters.unlabelled,
  ]);
  return sql`${withUnknownTasks(general)}
    UNION ALL
    SELECT u.*
    FROM (SELECT ${ROUTING_COLUMNS} FROM ${auto_routing_usage_hourly} r) u
    WHERE u.hour >= ${segment.start}::timestamptz
      AND u.hour < ${segment.end}::timestamptz
      AND ${sql.join([...conditions, compatible, ...filters.routing], sql` AND `)}`;
}

/**
 * The row source of Auto routing analytics for one read: the rows of
 * `usageSourceSql`, with `task_type` and `subtask_type` columns. Built hours
 * read the routing rollup where `compatibleRoutingHourSql` holds. Live usage
 * has no labels.
 *
 * Every branch, the routing rows, the general complement and the live rows,
 * applies the read's scope and dimension `conditions`, which is what keeps a
 * read within its authorized scope. The general and live branches are built by
 * `usageSourceSql`; the routing branch adds them itself.
 *
 * Task filters only narrow: the routing branch compares its codes, and the
 * general and live branches, whose labels are all `unknown`, get a literal
 * `false` when the filters leave out `unknown` usage, so the planner skips
 * their scans. `queryUsage` calls the source on every attempt, so the live
 * savepoint and its fallback read the same filters.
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
export function taskRowSource(filters: TaskFilters = {}): UsageRowSource {
  const taskFilters = {
    routing: [
      ...codeListSql(
        sql`u.task_type`,
        filters.taskTypes,
        filters.excludedTaskTypes,
        TASK_TYPE_CODES
      ),
      ...codeListSql(
        sql`u.subtask_type`,
        filters.subtaskTypes,
        filters.excludedSubtaskTypes,
        SUBTASK_TYPE_CODES
      ),
    ],
    unlabelled: taskFiltersDropUnknown(filters) ? [sql`false`] : [],
  };
  return (rows, conditions) => {
    const branches = rows.rollup.map(segment =>
      taskSegmentSql(segment, conditions('rollup'), taskFilters)
    );
    if (rows.live) {
      branches.push(
        withUnknownTasks(
          usageSourceSql({ rollup: [], live: rows.live }, mode => [
            ...conditions(mode),
            ...taskFilters.unlabelled,
          ])
        )
      );
    }
    if (branches.length === 0) throw new Error('A usage read needs at least one row source');
    const mode = !rows.live ? 'rollup' : rows.rollup.length === 0 ? 'live' : 'mixed';
    return { mode, from: sql`(${sql.join(branches, sql` UNION ALL `)}) u` };
  };
}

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
