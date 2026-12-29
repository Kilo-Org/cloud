import { describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  AUTO_ROUTING_TASK_DIMENSIONS,
  USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS,
  USAGE_ROLLUP_LIVE_TEXT_COLUMNS,
  USAGE_SOURCE_COLUMNS,
} from '@kilocode/db';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import type { UsageReadMode, UsageRows } from '@/lib/usage-analytics/query';
import { AutoRoutingBreakdownDimensionSchema } from '@/routers/auto-routing-analytics-schemas';
import {
  AUTO_ROUTING_DIMENSIONS,
  hasTaskFilters,
  taskFiltersDropUnknown,
  taskRowSource,
} from './task-row-source';

const dialect = new PgDialect();

const rows: UsageRows = {
  rollup: [
    { table: 'usage_hourly', start: '2026-11-10T00:00:00.000Z', end: '2026-11-11T00:00:00.000Z' },
    { table: 'usage_hourly', start: '2026-11-12T00:00:00.000Z', end: '2026-11-13T00:00:00.000Z' },
  ],
  live: {
    kind: 'unbuilt',
    window: { start: '2026-12-15T12:00:00.000Z', end: '2026-12-15T13:00:00.000Z' },
    scope: { organizationIds: ['00000000-0000-4000-8000-000000000001'], userId: null },
  },
};

const conditions = (mode: UsageReadMode) => [
  sql.raw(`u.organization_numeric_id = 4242 /* ${mode} */`),
];

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe('taskRowSource', () => {
  test('applies the read conditions to every branch', () => {
    const source = taskRowSource()(rows, conditions);
    const { sql: text } = dialect.sqlToQuery(source.from);

    expect(source.mode).toBe('mixed');
    // Each built run has a general branch and a routing branch; the live hour has one.
    expect(occurrences(text, 'FROM usage_hourly u')).toBe(2);
    expect(occurrences(text, 'FROM "auto_routing_usage_hourly" r')).toBe(2);
    expect(occurrences(text, 'u.organization_numeric_id = 4242 /* rollup */')).toBe(4);
    expect(occurrences(text, 'u.organization_numeric_id = 4242 /* live */')).toBe(1);
  });

  test('refuses daily runs, whose task labels are not checked', () => {
    expect(() =>
      taskRowSource()(
        {
          rollup: [
            {
              table: 'usage_daily',
              start: '2026-11-10T00:00:00.000Z',
              end: '2026-11-11T00:00:00.000Z',
            },
          ],
          live: null,
        },
        conditions
      )
    ).toThrow('Task labels are read from usage_hourly only');
  });
});

describe('taskRowSource column projections', () => {
  test('projects the canonical usage columns and task labels in every branch', () => {
    const { sql: text } = dialect.sqlToQuery(taskRowSource()(rows, conditions).from);
    const generalOnly: readonly string[] = USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS;
    const liveText: readonly string[] = USAGE_ROLLUP_LIVE_TEXT_COLUMNS;
    const generalProjection = [
      ...USAGE_SOURCE_COLUMNS.map(column => `u.${column}`),
      ...AUTO_ROUTING_TASK_DIMENSIONS.map(column => `NULL::smallint AS ${column}`),
    ].join(', ');
    const routingProjection = [
      ...USAGE_SOURCE_COLUMNS.map(column => {
        if (generalOnly.includes(column)) return `NULL::boolean AS ${column}`;
        if (liveText.includes(column)) return `NULL::text AS ${column}`;
        return `r.${column}`;
      }),
      ...AUTO_ROUTING_TASK_DIMENSIONS.map(
        column => `CASE WHEN blank_alias.auto_model_id IS NULL THEN r.${column} END AS ${column}`
      ),
    ].join(', ');

    const normalized = text.replace(/\s+/g, ' ');
    const routingBranch = [
      `SELECT ${routingProjection} FROM "auto_routing_usage_hourly" r`,
      'LEFT JOIN auto_model blank_alias',
      "ON blank_alias.auto_model_id = r.auto_model_id AND btrim(blank_alias.auto_model) = ''",
    ].join(' ');

    expect(occurrences(normalized, `SELECT ${generalProjection} FROM`)).toBe(3);
    expect(occurrences(normalized, routingBranch)).toBe(2);
  });
});

describe('taskRowSource with task filters', () => {
  // The general and live branches end with the read conditions, then the
  // literal `false` when the filters leave out unknown usage.
  const UNLABELLED_FALSE = ' AND false)';

  test('an include filter compares routing codes and folds away the unlabelled branches', () => {
    const source = taskRowSource({ taskTypes: ['implementation', 'debugging'] })(rows, conditions);
    const { sql: text, params } = dialect.sqlToQuery(source.from);

    expect(occurrences(text, 'COALESCE(u.task_type = ANY($')).toBe(2);
    expect(occurrences(text, UNLABELLED_FALSE)).toBe(3);
    expect(occurrences(text, 'u.organization_numeric_id = 4242 /* rollup */')).toBe(4);
    expect(occurrences(text, 'u.organization_numeric_id = 4242 /* live */')).toBe(1);
    expect(params).toContainEqual([TASK_TYPE_CODES.implementation, TASK_TYPE_CODES.debugging]);
  });

  test('an exclude filter keeps unknown usage', () => {
    const source = taskRowSource({ excludedSubtaskTypes: ['bug_fixing'] })(rows, conditions);
    const { sql: text, params } = dialect.sqlToQuery(source.from);

    expect(occurrences(text, 'NOT (COALESCE(u.subtask_type = ANY($')).toBe(2);
    expect(text).not.toContain(UNLABELLED_FALSE);
    expect(params).toContainEqual([SUBTASK_TYPE_CODES.bug_fixing]);
  });

  test('a listed unknown matches NULL and unrecognized codes and keeps the unlabelled branches', () => {
    const source = taskRowSource({ taskTypes: ['unknown'] })(rows, conditions);
    const { sql: text, params } = dialect.sqlToQuery(source.from);

    expect(occurrences(text, 'COALESCE((u.task_type IS NULL OR NOT (u.task_type = ANY($')).toBe(2);
    expect(text).not.toContain(UNLABELLED_FALSE);
    expect(params).toContainEqual(Object.values(TASK_TYPE_CODES));
  });

  test.each([
    [{}, false, false],
    [{ taskTypes: [] }, false, false],
    [{ taskTypes: ['implementation'] }, true, true],
    [{ taskTypes: ['implementation', 'unknown'] }, false, true],
    [{ excludedSubtaskTypes: ['bug_fixing'] }, false, true],
    [{ excludedTaskTypes: ['unknown'] }, true, true],
    [{ subtaskTypes: ['unknown'], excludedTaskTypes: ['debugging'] }, false, true],
  ] as const)('%j drops unknown usage: %s', (filters, dropsUnknown, filtered) => {
    expect(taskFiltersDropUnknown(filters)).toBe(dropsUnknown);
    expect(hasTaskFilters(filters)).toBe(filtered);
  });
});

describe('AUTO_ROUTING_DIMENSIONS', () => {
  test('defines exactly the API dimensions, each on its own column', () => {
    expect(Object.keys(AUTO_ROUTING_DIMENSIONS).sort()).toEqual(
      [...AutoRoutingBreakdownDimensionSchema.options].sort()
    );
    const idColumns = Object.values(AUTO_ROUTING_DIMENSIONS).map(def => def.idColumn);
    expect(new Set(idColumns).size).toBe(idColumns.length);
  });

  test('labels task codes from the taxonomy', () => {
    expect(AUTO_ROUTING_DIMENSIONS.taskType).toMatchObject({
      idColumn: 'task_type',
      tableId: 'column1',
      tableValue: 'column2',
      placeholder: 'unknown',
    });
    expect(AUTO_ROUTING_DIMENSIONS.taskType.table).toContain("(1, 'implementation')");
    expect(AUTO_ROUTING_DIMENSIONS.subtaskType.table).toContain("(18, 'multi_step_execution')");
  });
});
