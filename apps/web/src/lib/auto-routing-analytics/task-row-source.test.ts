import { describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { UsageReadMode, UsageRows } from '@/lib/usage-analytics/query';
import { AutoRoutingBreakdownDimensionSchema } from '@/routers/auto-routing-analytics-schemas';
import { AUTO_ROUTING_DIMENSIONS, taskRowSource } from './task-row-source';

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
    const source = taskRowSource(rows, conditions);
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
      taskRowSource(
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
