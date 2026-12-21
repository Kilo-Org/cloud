import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { insertUsageDaily, recordUsageDays } from '@/tests/helpers/usage-daily.helper';
import {
  cachedWeekCacheSchema,
  invalidateLeaderboardProviderRaceCache,
  loadLiveProviderRace,
  MAX_CACHED_WEEKS,
  WEEK_CACHE_TTL_MS,
} from '@/lib/public-reports/leaderboard-provider-race';
import { LIVE_PROVIDER_RACE_START } from '@/lib/public-reports/provider-race-schema';

type MockRedisState = {
  store: Map<string, string>;
  expirations: Map<string, number>;
  failures: { get?: Error; set?: Error; del?: Error };
  client: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, options?: { ex?: number }) => Promise<string>;
    del: (key: string) => Promise<number>;
  };
  getRedisClient: () => Promise<MockRedisState['client']>;
};

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const globalState = globalThis as typeof globalThis & {
    __leaderboardProviderRaceRedisMock?: MockRedisState;
  };
  const existing = globalState.__leaderboardProviderRaceRedisMock;
  if (existing) {
    return { getRedisClient: existing.getRedisClient };
  }
  const store = new Map<string, string>();
  const expirations = new Map<string, number>();
  const failures: MockRedisState['failures'] = {};
  const client = {
    get: jest.fn(async (key: string) => {
      if (failures.get) throw failures.get;
      return store.get(key) ?? null;
    }),
    set: jest.fn(async (key: string, value: string, options?: { ex?: number }) => {
      if (failures.set) throw failures.set;
      store.set(key, value);
      if (options?.ex !== undefined) expirations.set(key, options.ex);
      return 'OK';
    }),
    del: jest.fn(async (key: string) => {
      if (failures.del) throw failures.del;
      expirations.delete(key);
      return store.delete(key) ? 1 : 0;
    }),
  };
  const state: MockRedisState = {
    store,
    expirations,
    failures,
    client,
    getRedisClient: jest.fn(async () => client),
  };
  globalState.__leaderboardProviderRaceRedisMock = state;
  return { getRedisClient: state.getRedisClient };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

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

function getMockRedisState(): MockRedisState {
  const state = (
    globalThis as typeof globalThis & {
      __leaderboardProviderRaceRedisMock?: MockRedisState;
    }
  ).__leaderboardProviderRaceRedisMock;
  if (!state) throw new Error('Redis test double was not initialized');
  return state;
}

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

function expectOnlyErrorNameLogged(errorTypeName: string, secretMessage: string): void {
  const calls = jest.mocked(warnExceptInTest).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  for (const [message] of calls) {
    expect(String(message)).toContain(errorTypeName);
    expect(String(message)).not.toContain(secretMessage);
  }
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

const redis = getMockRedisState();

function storedWeeks() {
  const raw = redis.store.get(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY);
  if (raw === undefined) throw new Error('Expected cached weeks in Redis');
  return cachedWeekCacheSchema.parse(JSON.parse(raw));
}

describe('loadLiveProviderRace', () => {
  beforeEach(async () => {
    redis.store.clear();
    redis.expirations.clear();
    delete redis.failures.get;
    delete redis.failures.set;
    delete redis.failures.del;
    jest.clearAllMocks();
    await cleanupDbForTest();
  });

  afterEach(() => {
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
    expect(redis.client.set).toHaveBeenCalledTimes(1);
    expect(redis.expirations.get(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(
      WEEK_CACHE_TTL_MS / 1000
    );
    expect(storedWeeks()[0]?.rows).toEqual(first);

    const second = await loadLiveProviderRace();
    expect(second).toEqual(first);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.client.set).toHaveBeenCalledTimes(1);
  });

  test('shares cached weeks across cold isolates through Redis', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const first = await loadLiveProviderRace();
    expect(first).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);

    await jest.isolateModulesAsync(async () => {
      const freshDrizzle = await import('@kilocode/web-shared/lib/drizzle');
      const freshLeaderboard = await import('@/lib/public-reports/leaderboard-provider-race');
      const freshExecuteSpy = jest.spyOn(freshDrizzle.readDb, 'execute');
      try {
        await expect(freshLeaderboard.loadLiveProviderRace()).resolves.toEqual(first);
        expect(usageScanSql(freshExecuteSpy)).toHaveLength(0);
      } finally {
        freshExecuteSpy.mockRestore();
        await freshDrizzle.closeAllDrizzleConnections();
      }
    });
  });

  test('scans only a newly completed week and coalesces its day range', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    executeSpy.mockClear();
    jest.mocked(redis.client.set).mockClear();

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
    expect(redis.client.set).toHaveBeenCalledTimes(1);
    expect(storedWeeks().map(entry => entry.weekStart)).toEqual([week1Start, week2Start]);
  });

  test('rescans a cached week when any usage_daily_days watermark changes', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    const watermarkChanges = [
      sql`update usage_daily_days set built_at = built_at + interval '1 second' where day = ${week1Start}::date`,
      sql`update usage_daily_days set hours_built_at = hours_built_at + interval '1 second' where day = ${week1Start}::date`,
      sql`update usage_daily_days set rows = rows + 1 where day = ${week1Start}::date`,
    ];
    let expectedScans = 1;
    for (const change of watermarkChanges) {
      await db.execute(change);
      await loadLiveProviderRace();
      expectedScans += 1;
      expect(usageScanSql(executeSpy)).toHaveLength(expectedScans);
    }

    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 90);
    await db.execute(sql`
      update usage_daily_days
      set rows = rows + 1
      where day = ${week1Start}::date
    `);
    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 101 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(5);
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
    expect(redis.store.has(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(false);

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
    expect(redis.store.has(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(true);
  });

  test('sets Redis expiration to the remaining entry TTL when evicting an incomplete week', async () => {
    let now = Date.UTC(2026, 11, 1);
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await recordUsageDays(week1Start, week1End);
    await recordUsageDays(week2Start, week2End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    await insertUsage(week2Start, 'zai/glm-5.3-flash', 29);
    await loadLiveProviderRace();
    expect(redis.expirations.get(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(
      WEEK_CACHE_TTL_MS / 1000
    );

    await db.execute(sql`delete from usage_daily_days where day = ${week1Start}::date`);
    now += HOUR_MS;
    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week2Start, provider: 'Z.ai', isOpenWeights: true, tokens: 30 },
    ]);
    expect(redis.expirations.get(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(
      (WEEK_CACHE_TTL_MS - HOUR_MS) / 1000
    );
    expect(storedWeeks().map(entry => entry.weekStart)).toEqual([week2Start]);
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
    const firstStored = storedWeeks();
    expect(firstStored).toHaveLength(MAX_CACHED_WEEKS);
    expect(firstStored[0]?.weekStart).toBe(weeks[1]!.week_start);
    expect(firstStored.at(-1)?.weekStart).toBe(weeks[MAX_CACHED_WEEKS]!.week_start);

    // The oldest week was evicted, so only it is rescanned while the rest hit the cache.
    await loadLiveProviderRace();
    const scans = usageScanSql(executeSpy);
    expect(scans).toHaveLength(2);
    expect(scans[1]).toContain(weeks[0]!.week_start);
    expect(scans[1]).not.toContain(weeks[2]!.week_start);
    const secondStored = storedWeeks();
    expect(secondStored).toHaveLength(MAX_CACHED_WEEKS);
    expect(secondStored.map(entry => entry.weekStart)).not.toContain(weeks[0]!.week_start);
  });

  test('explicit invalidation deletes the shared cache and forces a rescan', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');
    await loadLiveProviderRace();
    expect(redis.store.has(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(true);
    expect(usageScanSql(executeSpy)).toHaveLength(1);

    await invalidateLeaderboardProviderRaceCache();
    expect(redis.store.has(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(false);

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(2);
  });

  test.each([
    ['malformed JSON', '{not json'],
    [
      'schema-invalid payload',
      JSON.stringify([
        {
          weekStart: week1Start,
          builtAt: '2026-12-01 00:00:00+00',
          hoursBuiltAt: '2026-11-30 00:00:00+00',
          totalRows: 7,
          expiresAt: Date.now() + WEEK_CACHE_TTL_MS,
          rows: [
            {
              weekStart: week1Start,
              provider: 'Anthropic',
              isOpenWeights: false,
              tokens: 'not-a-number',
            },
          ],
        },
      ]),
    ],
  ])('recovers from a %s payload stored in Redis', async (_label, payload) => {
    redis.store.set(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY, payload);
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.client.del).toHaveBeenCalledWith(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY);
    expect(storedWeeks()).toHaveLength(1);

    executeSpy.mockClear();
    await expect(loadLiveProviderRace()).resolves.toEqual(rows);
    expect(usageScanSql(executeSpy)).toHaveLength(0);
  });

  test('treats an already-deserialized Redis array payload as a cache hit', async () => {
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const rows = await loadLiveProviderRace();
    const cached = storedWeeks();

    const executeSpy = jest.spyOn(readDb, 'execute');
    jest.mocked(redis.client.get).mockImplementationOnce(async () => cached as never);
    jest.mocked(redis.client.set).mockClear();
    jest.mocked(redis.client.del).mockClear();

    await expect(loadLiveProviderRace()).resolves.toEqual(rows);
    expect(usageScanSql(executeSpy)).toHaveLength(0);
    expect(redis.client.set).not.toHaveBeenCalled();
    expect(redis.client.del).not.toHaveBeenCalled();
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

  test('fails open to PostgreSQL when Redis reads fail', async () => {
    redis.failures.get = new Error('secret-read-message');
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expectOnlyErrorNameLogged('Error', 'secret-read-message');
  });

  test('fails open to PostgreSQL when Redis writes fail', async () => {
    redis.failures.set = new Error('secret-write-message');
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(redis.store.has(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY)).toBe(false);
    expectOnlyErrorNameLogged('Error', 'secret-write-message');
  });

  test('fails open to PostgreSQL when deleting a corrupt cache entry fails', async () => {
    redis.store.set(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY, '{not json');
    redis.failures.del = new Error('secret-delete-message');
    await recordUsageDays(week1Start, week1End);
    await insertUsage(week1Start, 'anthropic/claude-opus-5.5', 9);
    const executeSpy = jest.spyOn(readDb, 'execute');

    const rows = await loadLiveProviderRace();
    expect(rows).toEqual([
      { weekStart: week1Start, provider: 'Anthropic', isOpenWeights: false, tokens: 10 },
    ]);
    expect(usageScanSql(executeSpy)).toHaveLength(1);
    expect(storedWeeks()).toHaveLength(1);
    expectOnlyErrorNameLogged('Error', 'secret-delete-message');
  });

  test('explicit invalidation fails open when Redis deletes fail', async () => {
    redis.store.set(LEADERBOARD_PROVIDER_RACE_WEEKS_REDIS_KEY, 'stale');
    redis.failures.del = new Error('secret-invalidate-message');

    await expect(invalidateLeaderboardProviderRaceCache()).resolves.toBeUndefined();
    expectOnlyErrorNameLogged('Error', 'secret-invalidate-message');
  });
});
