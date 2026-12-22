import { describe, expect, it } from '@jest/globals';
import { getTableColumns } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { usage_daily } from './schema';
import {
  USAGE_DAILY_DIMENSIONS,
  USAGE_DAILY_MEASURES,
  USAGE_HOURLY_SETTLE_MS,
  USAGE_HOURLY_START,
  HOUR_MS,
  DAY_MS,
  buildUsageDailyDaysToBuildQuery,
  buildUsageDailyDeleteQuery,
  buildUsageDailyLockQuery,
  buildUsageDailyPartitionDefinition,
  buildUsageDailyRebuildQuery,
  buildUsageHourlyPartitionDefinition,
} from './usage-rollup';

const dialect = new PgDialect();

describe('usage rollup contract', () => {
  it('covers every non-day usage_daily column exactly once', () => {
    const schemaColumns = Object.keys(getTableColumns(usage_daily)).filter(name => name !== 'day');
    const listed = [...USAGE_DAILY_DIMENSIONS, ...USAGE_DAILY_MEASURES];

    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...schemaColumns].sort());
  });

  it('keeps the shared timing constants', () => {
    expect(USAGE_HOURLY_START).toBe('2025-04-01T00:00:00.000Z');
    expect(USAGE_HOURLY_SETTLE_MS).toBe(5 * 60 * 1000);
    expect(HOUR_MS).toBe(60 * 60 * 1000);
    expect(DAY_MS).toBe(24 * HOUR_MS);
  });

  it('renders the monthly usage partition DDL', () => {
    const month = new Date('2025-04-01T00:00:00.000Z');

    expect(buildUsageHourlyPartitionDefinition(month)).toEqual({
      name: 'usage_hourly_2025_04',
      statement:
        'CREATE TABLE IF NOT EXISTS "public"."usage_hourly_2025_04" PARTITION OF "public"."usage_hourly" FOR VALUES FROM (\'2025-04-01T00:00:00.000Z\') TO (\'2025-05-01T00:00:00.000Z\')',
    });
    expect(buildUsageDailyPartitionDefinition(month)).toEqual({
      name: 'usage_daily_2025_04',
      statement:
        'CREATE TABLE IF NOT EXISTS "public"."usage_daily_2025_04" PARTITION OF "public"."usage_daily" FOR VALUES FROM (\'2025-04-01\') TO (\'2025-05-01\')',
    });
  });

  it('renders the daily days-to-build query with optional bounds and order', () => {
    const all = dialect.sqlToQuery(buildUsageDailyDaysToBuildQuery({ from: USAGE_HOURLY_START }));
    expect(all.sql).toContain('WHERE hour >= $1::timestamptz');
    expect(all.sql).not.toContain('hour <');
    expect(all.sql).toContain('ORDER BY hours.day DESC');
    expect(all.params).toEqual([USAGE_HOURLY_START, 24]);

    const ranged = dialect.sqlToQuery(
      buildUsageDailyDaysToBuildQuery({
        from: '2025-04-01T00:00:00.000Z',
        to: '2025-05-01T00:00:00.000Z',
        order: 'asc',
      })
    );
    expect(ranged.sql).toContain('AND hour < $2::timestamptz');
    expect(ranged.sql).toContain('ORDER BY hours.day ASC');
    expect(ranged.params).toEqual(['2025-04-01T00:00:00.000Z', '2025-05-01T00:00:00.000Z', 24]);
  });

  it('renders the daily lock, delete, and rebuild SQL', () => {
    const day = '2025-04-01';

    const lock = dialect.sqlToQuery(buildUsageDailyLockQuery(day));
    expect(lock.sql).toContain("pg_advisory_xact_lock(hashtext('usage_daily')");
    expect(lock.params).toEqual([day]);

    const del = dialect.sqlToQuery(buildUsageDailyDeleteQuery(day));
    expect(del.sql).toBe('DELETE FROM usage_daily WHERE day = $1::date');
    expect(del.params).toEqual([day]);

    const rebuild = dialect.sqlToQuery(buildUsageDailyRebuildQuery(day));
    expect(rebuild.sql).toContain(
      `INSERT INTO usage_daily (day, ${USAGE_DAILY_DIMENSIONS.join(', ')}, ${USAGE_DAILY_MEASURES.join(', ')})`
    );
    expect(rebuild.sql).toContain('WHERE hours.hours = $7');
    expect(rebuild.sql).toContain('ON CONFLICT (day) DO UPDATE');
    expect(rebuild.sql).toContain('RETURNING rows');
    expect(rebuild.params).toEqual([
      day,
      '2025-04-01T00:00:00.000Z',
      '2025-04-02T00:00:00.000Z',
      '2025-04-01T00:00:00.000Z',
      '2025-04-02T00:00:00.000Z',
      day,
      24,
    ]);
  });
});
