import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { insertUsageDaily, recordUsageDays } from '@/tests/helpers/usage-daily.helper';
import {
  invalidateLeaderboardProviderRaceCache,
  loadLiveProviderRace,
  MAX_CACHED_WEEKS,
  WEEK_CACHE_TTL_MS,
} from '@/lib/public-reports/leaderboard-provider-race';
import { LIVE_PROVIDER_RACE_START } from '@/lib/public-reports/provider-race-schema';

const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const week1Start = LIVE_PROVIDER_RACE_START;
const week1End = addDays(week1Start, 7);
const week1LastDay = addDays(week1Start, 6);
const week2Start = week1End;
const week2End = addDays(week2Start, 7);
const week3Start = week2End;
const week3End = addDays(week3Start, 7);

function collectSqlStrings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(item => collectSqlStrings(item, seen));
  if (value && typeof value === 'object') {
    if (seen.has(value)) return [];
    seen.add(value);
    return Object.values(value as Record<string, unknown>).flatMap(item =>
      collectSqlStrings(item, seen)
    );
  }
  return [];
}

function usageScanSql(spy: { mock: { calls: readonly unknown[][] } }): string[] {
  return spy.mock.calls
    .map(call => collectSqlStrings(call[0]).join(' '))
    .filter(sqlText => sqlText.includes('from usage_daily as daily'));
}

async function insertUsage(day: string, model: string, tokens: number) {
  await insertUsageDaily({
    day,
    model,
    requestedModel: null,
    inputTokens: tokens,
    outputTokens: 1,
  });
}

describe('loadLiveProviderRace', () => {
  beforeEach(async () => {
    invalidateLeaderboardProviderRaceCache();
    await cleanupDbForTest();
  });

  afterEach(() => {
    invalidateLeaderboardProviderRaceCache();
    jest.restoreAllMocks();
  });

  test('reuses cached complete weeks without scanning usage_daily on steady-state refreshes', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'nvidia/nemotron-3-ultra-550b-a55b:free', 99);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const first = await loadLiveProviderRace();
    expect(first).toEqual([
      { weekStart: week1Start, provider: 'NVIDIA', isOpenWeights: true, tokens: 100 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    const second = await loadLiveProviderRace();
    expect(second).toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('scans only a newly completed week and coalesces its day range', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    executeSpy.mockClear();

    await recordUsageDays(week2Start, week2End);
    await insertUsage(week2Start, 'zai/glm-5.3-flash', 29);

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
      { weekStart: week2Start, provider: 'Z.ai', isOpenWeights: true, tokens: 30 },
    ]);
    const scans = usageScanSql(executeSpy);
    expect(scans).toHaveLength(1);
    expect(scans[0]).toContain(week2Start);
    expect(scans[0]).toContain(week2End);
    expect(scans[0]).not.toContain(week1Start);
  });

  test('rescans a cached week when its usage_daily_days watermark changes', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    executeSpy.mockClear();

    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 90);
    await db.execute(sql`
      update usage_daily_days
      set built_at = built_at + interval '1 second',
          hours_built_at = hours_built_at + interval '1 second',
          rows = rows + 1
      where day = ${week1Start}::date
    `);

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 101 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('evicts a cached week when it becomes incomplete and rescans it after repair', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const original = await db.execute<{
      rows: number;
      built_at: string;
      hours_built_at: string;
    }>(sql`
      select rows, built_at::text as built_at, hours_built_at::text as hours_built_at
      from usage_daily_days
      where day = ${week1LastDay}::date
    `);
    const savedDay = original.rows[0]!;
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    executeSpy.mockClear();

    await db.execute(sql`delete from usage_daily_days where day = ${week1LastDay}::date`);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 290);
    expect(await loadLiveProviderRace()).toEqual([]);
    expect(usageScanSql(executeSpy)).toHaveLength(0);

    await db.execute(sql`
      insert into usage_daily_days (day, rows, built_at, hours_built_at)
      values (
        ${week1LastDay}::date,
        ${savedDay.rows},
        ${savedDay.built_at}::timestamptz,
        ${savedDay.hours_built_at}::timestamptz
      )
    `);
    executeSpy.mockClear();

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 301 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
  });

  test('expires cached weeks after WEEK_CACHE_TTL_MS', async () => {
    let now = Date.UTC(2026, 11, 1);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');

    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    now += WEEK_CACHE_TTL_MS - 1;
    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    now += 1;
    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(2);
  });

  test('bounds the cache to MAX_CACHED_WEEKS and evicts the oldest week', async () => {
    const weeks = Array.from({ length: MAX_CACHED_WEEKS + 1 }, (_, index) => {
      const start = addDays(week1Start, index * 7);
      return {
        week_start: start,
        max_built_at: '2026-12-01 00:00:00+00',
        max_hours_built_at: '2026-11-30 00:00:00+00',
        total_rows: 7,
      };
    });
    const executeSpy = jest.spyOn(readDb, 'execute').mockImplementation((async (query: unknown) => {
      const sqlText = collectSqlStrings(query).join(' ');
      if (sqlText.includes('from usage_daily_days as days')) {
        return { rows: weeks };
      }
      return {
        rows: [
          {
            week_start: weeks[0]!.week_start,
            model: 'anthropic/claude-opus-5.5',
            requested_model: null,
            tokens: 1,
          },
        ],
      };
    }) as never);

    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    // The oldest week was evicted, so only it is rescanned while the rest hit the cache.
    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(2);
  });

  test('coalesces non-contiguous missing weeks with separate day-range predicates', async () => {
    const weeks = [week1Start, week2Start, week3Start].map(weekStart => ({
      week_start: weekStart,
      max_built_at: '2026-12-01 00:00:00+00',
      max_hours_built_at: '2026-11-30 00:00:00+00',
      total_rows: 7,
    }));
    const executeSpy = jest.spyOn(readDb, 'execute').mockImplementation((async (query: unknown) => {
      const sqlText = collectSqlStrings(query).join(' ');
      if (sqlText.includes('from usage_daily_days as days')) {
        return { rows: weeks };
      }
      return { rows: [] };
    }) as never);

    await loadLiveProviderRace();
    executeSpy.mockClear();
    weeks[0]!.max_built_at = '2026-12-02 00:00:00+00';
    weeks[2]!.max_built_at = '2026-12-02 00:00:00+00';

    await loadLiveProviderRace();
    const scans = usageScanSql(executeSpy);
    expect(scans).toHaveLength(1);
    expect(scans[0]).toContain(week1Start);
    expect(scans[0]).toContain(week3Start);
    expect(scans[0]).toContain(week3End);
    expect(scans[0]).toMatch(/ or /);
  });
});
