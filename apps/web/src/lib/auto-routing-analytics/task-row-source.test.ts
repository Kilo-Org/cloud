import { describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import type { UsageReadMode, UsageRows } from '@/lib/usage-analytics/query';
import {
  AutoRoutingBreakdownDimensionSchema,
  type AutoRoutingBreakdownDimension,
} from '@/routers/auto-routing-analytics-schemas';
import {
  AUTO_ROUTING_DIMENSIONS,
  hasTaskFilters,
  taskFiltersDropUnknown,
  taskRowSource,
  usesTaskLabels,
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

describe('usesTaskLabels', () => {
  const cases: readonly {
    name: string;
    dimensions: readonly (AutoRoutingBreakdownDimension | undefined)[];
    filters: Parameters<typeof usesTaskLabels>[1];
    expected: boolean;
  }[] = [
    { name: 'no dimensions or filters', dimensions: [], filters: {}, expected: false },
    {
      name: 'empty task filter arrays',
      dimensions: [],
      filters: { taskTypes: [], subtaskTypes: [], excludedTaskTypes: [] },
      expected: false,
    },
    { name: 'an undefined split', dimensions: [undefined], filters: {}, expected: false },
    {
      name: 'a usage dimension',
      dimensions: ['model', 'organization'],
      filters: {},
      expected: false,
    },
    {
      name: 'a task dimension',
      dimensions: ['model', 'taskType'],
      filters: {},
      expected: true,
    },
    { name: 'a subtask dimension', dimensions: ['subtaskType'], filters: {}, expected: true },
    {
      name: 'an include task filter',
      dimensions: [],
      filters: { taskTypes: ['implementation'] },
      expected: true,
    },
    {
      name: 'an exclude subtask filter',
      dimensions: ['model'],
      filters: { excludedSubtaskTypes: ['unknown'] },
      expected: true,
    },
  ];

  test.each(cases)('$name: $expected', ({ dimensions, filters, expected }) => {
    expect(usesTaskLabels(dimensions, filters)).toBe(expected);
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
