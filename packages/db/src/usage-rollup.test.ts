import { describe, expect, it } from '@jest/globals';
import { getTableColumns } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';

import {
  auto_routing_usage_hourly,
  leaderboard_usage_daily,
  usage_daily,
  usage_hourly,
} from './schema';
import {
  AUTO_ROUTING_BIGINT_MEASURES,
  AUTO_ROUTING_SAVINGS_MEASURES,
  AUTO_ROUTING_TASK_DIMENSIONS,
  LEADERBOARD_USAGE_DIMENSIONS,
  LEADERBOARD_USAGE_MEASURES,
  USAGE_DAILY_DIMENSIONS,
  USAGE_DAILY_MEASURES,
  USAGE_HOURLY_SETTLE_MS,
  USAGE_HOURLY_START,
  USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS,
  USAGE_ROLLUP_LIVE_TEXT_COLUMNS,
  USAGE_ROLLUP_LOOKUP_TEXT_BY_ID_COLUMN,
  USAGE_ROLLUP_SHARED_BIGINT_MEASURES,
  USAGE_ROLLUP_SHARED_COUNT_MEASURES,
  USAGE_ROLLUP_SHARED_DIMENSIONS,
  USAGE_ROLLUP_SHARED_MEASURES,
  USAGE_ROLLUP_SHARED_RAW_DIMENSIONS,
  HOUR_MS,
  DAY_MS,
  buildLeaderboardUsageRebuildQuery,
  buildUsageDailyDaysToBuildQuery,
  buildUsageDailyLockQuery,
  buildUsageDailyPartitionDefinition,
  buildUsageDailyRebuildQuery,
  buildUsageHourlyPartitionDefinition,
} from './usage-rollup';

function schemaColumnOrder(table: PgTable, columns: readonly string[]): string[] {
  const wanted = new Set(columns);
  return Object.keys(getTableColumns(table)).filter(column => wanted.has(column));
}

function columnsOfType(table: PgTable, sqlType: string): string[] {
  const columns = getTableColumns(table) as Record<string, { getSQLType(): string }>;
  return Object.entries(columns)
    .filter(([, column]) => column.getSQLType() === sqlType)
    .map(([name]) => name)
    .sort();
}

const dialect = new PgDialect();

describe('usage rollup contract', () => {
  it('covers every non-day usage_daily column exactly once', () => {
    const schemaColumns = Object.keys(getTableColumns(usage_daily)).filter(name => name !== 'day');
    const listed = [...USAGE_DAILY_DIMENSIONS, ...USAGE_DAILY_MEASURES];

    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...schemaColumns].sort());
  });

  it('covers every non-day leaderboard_usage_daily column exactly once', () => {
    expect([...LEADERBOARD_USAGE_DIMENSIONS, ...LEADERBOARD_USAGE_MEASURES].sort()).toEqual(
      Object.keys(getTableColumns(leaderboard_usage_daily))
        .filter(name => name !== 'day')
        .sort()
    );
  });

  it('keeps the shared manifests aligned with the hourly, daily, and routing schemas', () => {
    const shared = [...USAGE_ROLLUP_SHARED_DIMENSIONS, ...USAGE_ROLLUP_SHARED_MEASURES];
    const dailyColumns = [...USAGE_DAILY_DIMENSIONS, ...USAGE_DAILY_MEASURES];
    const routingColumns = [
      ...USAGE_ROLLUP_SHARED_DIMENSIONS,
      ...USAGE_ROLLUP_SHARED_MEASURES,
      ...AUTO_ROUTING_TASK_DIMENSIONS,
      ...AUTO_ROUTING_SAVINGS_MEASURES,
    ];

    for (const columns of [shared, dailyColumns, routingColumns]) {
      expect(new Set(columns).size).toBe(columns.length);
    }
    expect(dailyColumns).toEqual([
      ...USAGE_ROLLUP_SHARED_DIMENSIONS,
      ...USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS,
      ...USAGE_ROLLUP_SHARED_MEASURES,
    ]);
    expect(USAGE_DAILY_MEASURES).toEqual([
      ...USAGE_ROLLUP_SHARED_BIGINT_MEASURES,
      ...USAGE_ROLLUP_SHARED_COUNT_MEASURES,
    ]);
    expect(Object.keys(getTableColumns(usage_hourly)).sort()).toEqual(
      [...dailyColumns, 'hour'].sort()
    );
    expect(Object.keys(getTableColumns(usage_daily)).sort()).toEqual(
      ['day', ...dailyColumns].sort()
    );
    expect(Object.keys(getTableColumns(auto_routing_usage_hourly)).sort()).toEqual(
      ['hour', ...routingColumns].sort()
    );

    for (const columns of [
      USAGE_ROLLUP_SHARED_DIMENSIONS,
      USAGE_ROLLUP_GENERAL_ONLY_DIMENSIONS,
      USAGE_ROLLUP_SHARED_BIGINT_MEASURES,
      USAGE_ROLLUP_SHARED_COUNT_MEASURES,
    ]) {
      expect(schemaColumnOrder(usage_hourly, columns)).toEqual([...columns]);
      expect(schemaColumnOrder(usage_daily, columns)).toEqual([...columns]);
    }
    expect(schemaColumnOrder(usage_hourly, AUTO_ROUTING_TASK_DIMENSIONS)).toEqual([]);
    expect(schemaColumnOrder(auto_routing_usage_hourly, AUTO_ROUTING_TASK_DIMENSIONS)).toEqual([
      ...AUTO_ROUTING_TASK_DIMENSIONS,
    ]);
    expect(schemaColumnOrder(auto_routing_usage_hourly, AUTO_ROUTING_SAVINGS_MEASURES)).toEqual([
      ...AUTO_ROUTING_SAVINGS_MEASURES,
    ]);
  });

  it('maps raw and live text dimensions onto the shared dimension ids', () => {
    const lookup = USAGE_ROLLUP_LOOKUP_TEXT_BY_ID_COLUMN as Readonly<Record<string, string>>;
    expect(USAGE_ROLLUP_SHARED_RAW_DIMENSIONS).toEqual(
      USAGE_ROLLUP_SHARED_DIMENSIONS.map(column => lookup[column] ?? column)
    );
    expect(USAGE_ROLLUP_LIVE_TEXT_COLUMNS).toEqual(Object.values(lookup));
  });

  it('keeps bigint and integer columns aligned with the measure manifests', () => {
    const bigintColumns = [...USAGE_ROLLUP_SHARED_BIGINT_MEASURES].sort();
    const integerColumns = [
      ...USAGE_ROLLUP_SHARED_DIMENSIONS,
      ...USAGE_ROLLUP_SHARED_COUNT_MEASURES,
    ].sort();

    for (const table of [usage_hourly, usage_daily]) {
      expect(columnsOfType(table, 'bigint')).toEqual(bigintColumns);
      expect(columnsOfType(table, 'integer')).toEqual(integerColumns);
    }
    expect(columnsOfType(auto_routing_usage_hourly, 'bigint')).toEqual(
      [...AUTO_ROUTING_BIGINT_MEASURES].sort()
    );
    expect(columnsOfType(auto_routing_usage_hourly, 'integer')).toEqual(
      [...integerColumns, 'auto_answer_count'].sort()
    );
  });

  it('keeps the shared timing constants', () => {
    expect(USAGE_HOURLY_START).toBe('2025-04-01T00:00:00.000Z');
    expect(USAGE_HOURLY_SETTLE_MS).toBe(5 * 60 * 1000);
    expect(HOUR_MS).toBe(60 * 60 * 1000);
    expect(DAY_MS).toBe(24 * HOUR_MS);
  });

  it('renders the monthly usage partition DDL with atomic privilege revocation', () => {
    const month = new Date('2025-04-01T00:00:00.000Z');

    const hourly = buildUsageHourlyPartitionDefinition(month);
    expect(hourly.name).toBe('usage_hourly_2025_04');
    expect(hourly.statement).toMatch(/^DO \$\$[\s\S]*END \$\$;$/);
    expect(hourly.statement).toContain(
      'CREATE TABLE IF NOT EXISTS "public"."usage_hourly_2025_04" PARTITION OF "public"."usage_hourly" FOR VALUES FROM (\'2025-04-01T00:00:00.000Z\') TO (\'2025-05-01T00:00:00.000Z\');'
    );
    expect(hourly.statement).toContain(
      'REVOKE ALL ON TABLE "public"."usage_hourly_2025_04" FROM PUBLIC RESTRICT;'
    );
    expect(hourly.statement).toContain(
      "FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::text[] LOOP"
    );
    expect(hourly.statement).toContain('pg_catalog.to_regrole(api_role) IS NOT NULL');

    const daily = buildUsageDailyPartitionDefinition(month);
    expect(daily.name).toBe('usage_daily_2025_04');
    expect(daily.statement).toMatch(/^DO \$\$[\s\S]*END \$\$;$/);
    expect(daily.statement).toContain(
      'CREATE TABLE IF NOT EXISTS "public"."usage_daily_2025_04" PARTITION OF "public"."usage_daily" FOR VALUES FROM (\'2025-04-01\') TO (\'2025-05-01\');'
    );
    expect(daily.statement).toContain(
      'REVOKE ALL ON TABLE "public"."usage_daily_2025_04" FROM PUBLIC RESTRICT;'
    );
    expect(daily.statement).toContain(
      "FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::text[] LOOP"
    );
    expect(daily.statement).toContain('pg_catalog.to_regrole(api_role) IS NOT NULL');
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

  it('renders the daily lock and folded rebuild SQL', () => {
    const day = '2025-04-01';

    const lock = dialect.sqlToQuery(buildUsageDailyLockQuery(day));
    expect(lock.sql).toContain("pg_advisory_xact_lock(hashtext('usage_daily')");
    expect(lock.params).toEqual([day]);

    const rebuild = dialect.sqlToQuery(buildUsageDailyRebuildQuery(day));
    expect(rebuild.sql).toContain('WITH deleted AS (');
    expect(rebuild.sql).toContain('DELETE FROM usage_daily WHERE day = $1::date');
    expect(rebuild.sql).toContain(
      `INSERT INTO usage_daily (day, ${USAGE_DAILY_DIMENSIONS.join(', ')}, ${USAGE_DAILY_MEASURES.join(', ')})`
    );
    expect(rebuild.sql).toContain('ORDER BY organization_numeric_id NULLS FIRST, user_numeric_id');
    expect(rebuild.sql).toContain('WHERE hours.hours = $8');
    expect(rebuild.sql).toContain('ON CONFLICT (day) DO UPDATE');
    expect(rebuild.sql).toContain('RETURNING rows');
    expect(rebuild.params).toEqual([
      day,
      day,
      '2025-04-01T00:00:00.000Z',
      '2025-04-02T00:00:00.000Z',
      '2025-04-01T00:00:00.000Z',
      '2025-04-02T00:00:00.000Z',
      day,
      24,
    ]);
  });

  it('renders the leaderboard rebuild with its folded delete', () => {
    const day = '2025-04-01';

    const rebuild = dialect.sqlToQuery(buildLeaderboardUsageRebuildQuery(day));
    expect(rebuild.sql).toContain('WITH deleted AS (');
    expect(rebuild.sql).toContain('DELETE FROM leaderboard_usage_daily WHERE day = $1::date');
    expect(rebuild.sql).toContain('INSERT INTO leaderboard_usage_daily');
    expect(rebuild.sql).toContain('INSERT INTO leaderboard_usage_daily_days');
    expect(rebuild.params).toEqual([day, day, day]);
  });
});
