import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { asc, eq, sql } from 'drizzle-orm';

import {
  leaderboard_usage_daily,
  leaderboard_usage_daily_days,
  usage_daily,
  usage_daily_days,
  usage_hourly_hours,
  usage_hourly_late_arrivals,
  usage_model,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db, type DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { insertUsageHourly } from '@/tests/helpers/usage-hourly.helper';
import {
  buildUsageDailyDays,
  MIN_DAY_START_BUDGET_MS,
  rebuildUsageDailyDay,
  usageDailyDaysToBuild,
} from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  errorExceptInTest: jest.fn(),
  logExceptInTest: jest.fn(),
}));

const BUILT_AT = '2026-11-12T00:00:00.000Z';
const LATER_BUILT_AT = '2026-11-12T01:00:00.000Z';

function hourOf(day: string, hour: number): string {
  return `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
}

/** Records the hours of `day` as built, all 24 unless `skipHours` leaves some out. */
async function recordDay(day: string, { builtAt = BUILT_AT, skipHours = [] as number[] } = {}) {
  const hours = Array.from({ length: 24 }, (_, hour) => hour).filter(
    hour => !skipHours.includes(hour)
  );
  await db
    .insert(usage_hourly_hours)
    .values(hours.map(hour => ({ hour: hourOf(day, hour), rows: 0, built_at: builtAt })));
}

async function dailyRows() {
  const rows = await db
    .select({
      day: usage_daily.day,
      userNumericId: usage_daily.user_numeric_id,
      model: usage_model.usage_model,
      isFree: usage_daily.is_free,
      inputTokens: usage_daily.input_tokens,
      outputTokens: usage_daily.output_tokens,
      cacheWriteTokens: usage_daily.cache_write_tokens,
      cacheHitTokens: usage_daily.cache_hit_tokens,
      cost: usage_daily.cost_microdollars,
      marketCost: usage_daily.market_cost_microdollars,
      latencyMsSum: usage_daily.latency_ms_sum,
      generationTimeMsSum: usage_daily.generation_time_ms_sum,
      requestCount: usage_daily.request_count,
      errorCount: usage_daily.error_count,
      cancelledCount: usage_daily.cancelled_count,
      latencyCount: usage_daily.latency_count,
      generationTimeCount: usage_daily.generation_time_count,
    })
    .from(usage_daily)
    .leftJoin(usage_model, eq(usage_model.usage_model_id, usage_daily.model_id))
    .orderBy(
      asc(usage_daily.day),
      asc(usage_daily.user_numeric_id),
      asc(usage_model.usage_model),
      asc(usage_daily.is_free)
    );
  return rows;
}

async function recordedDays() {
  const rows = await db.select().from(usage_daily_days).orderBy(asc(usage_daily_days.day));
  return rows.map(row => ({
    day: row.day,
    rows: row.rows,
    hoursBuiltAt: new Date(row.hours_built_at).toISOString(),
  }));
}

/** Shifts `Date.now()` forward by `ms` from the moment this is called. */
function jumpClockForward(ms: number) {
  const realNow = Date.now.bind(Date);
  return jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ms);
}

describe('usage daily rollup', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('sums the 24 hours of a day into one row per dimension combination and records the day', async () => {
    const day = '2026-11-10';
    await recordDay(day, { builtAt: '2026-11-11T02:00:00.000Z' });
    // The latest built_at of the day's hours is the one recorded.
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = ${LATER_BUILT_AT}::timestamptz
      WHERE hour = ${hourOf(day, 13)}::timestamptz
    `);
    const one = {
      inputTokens: 1_000,
      outputTokens: 500,
      cacheWriteTokens: 50,
      cacheHitTokens: 200,
      cost: 100,
      marketCost: 70,
      latencyMsSum: 120,
      latencyCount: 1,
      generationTimeMsSum: 900,
      generationTimeCount: 1,
    };
    // The same dimensions in three hours fold into one row.
    for (const hour of [0, 13, 23]) {
      await insertUsageHourly({
        hour: hourOf(day, hour),
        userNumericId: 1,
        model: 'acme/model',
        requestedModel: 'acme/model',
        provider: 'openrouter',
        mode: 'code',
        requestCount: 2,
        errorCount: 1,
        cancelledCount: 1,
        ...one,
      });
    }
    // Other dimensions stay apart: user, model and the free flag.
    await insertUsageHourly({
      hour: hourOf(day, 5),
      userNumericId: 2,
      model: 'acme/model',
      requestedModel: 'acme/model',
      provider: 'openrouter',
      mode: 'code',
      inputTokens: 7,
    });
    await insertUsageHourly({
      hour: hourOf(day, 6),
      userNumericId: 1,
      model: 'other/model',
      requestedModel: 'other/model',
      provider: 'openrouter',
      mode: 'code',
      inputTokens: 11,
    });
    await insertUsageHourly({
      hour: hourOf(day, 7),
      userNumericId: 1,
      model: 'acme/model',
      requestedModel: 'acme/model',
      provider: 'openrouter',
      mode: 'code',
      isFree: true,
      inputTokens: 13,
    });
    // Outside the day.
    await insertUsageHourly({ hour: hourOf('2026-11-09', 23), userNumericId: 1, inputTokens: 999 });
    await insertUsageHourly({ hour: hourOf('2026-11-11', 0), userNumericId: 1, inputTokens: 999 });

    const build = await rebuildUsageDailyDay(day, { db });

    expect(build).toEqual({ rows: 4, durationMs: expect.any(Number) });
    const base = {
      day,
      cacheWriteTokens: 0,
      cacheHitTokens: 0,
      cost: 0,
      marketCost: 0,
      latencyMsSum: 0,
      generationTimeMsSum: 0,
      errorCount: 0,
      cancelledCount: 0,
      latencyCount: 0,
      generationTimeCount: 0,
      outputTokens: 0,
      requestCount: 1,
      isFree: false,
    };
    expect(await dailyRows()).toEqual([
      {
        day,
        userNumericId: 1,
        model: 'acme/model',
        isFree: false,
        inputTokens: 3_000,
        outputTokens: 1_500,
        cacheWriteTokens: 150,
        cacheHitTokens: 600,
        cost: 300,
        marketCost: 210,
        latencyMsSum: 360,
        generationTimeMsSum: 2_700,
        requestCount: 6,
        errorCount: 3,
        cancelledCount: 3,
        latencyCount: 3,
        generationTimeCount: 3,
      },
      { ...base, userNumericId: 1, model: 'acme/model', isFree: true, inputTokens: 13 },
      { ...base, userNumericId: 1, model: 'other/model', inputTokens: 11 },
      { ...base, userNumericId: 2, model: 'acme/model', inputTokens: 7 },
    ]);
    expect(await recordedDays()).toEqual([{ day, rows: 4, hoursBuiltAt: LATER_BUILT_AT }]);
  });

  test("stores a day's rows clustered by organization, then user", async () => {
    const day = '2026-11-10';
    await recordDay(day);
    // Inserted out of order, across several hours.
    const scopes: [number | null, number | null][] = [
      [2, 5],
      [null, 9],
      [1, 3],
      [null, null],
      [1, 2],
      [null, 4],
      [2, 1],
      [null, 7],
    ];
    for (const [index, [organizationNumericId, userNumericId]] of scopes.entries()) {
      for (const model of ['acme/model', 'other/model']) {
        await insertUsageHourly({
          hour: hourOf(day, index * 3),
          organizationNumericId,
          userNumericId,
          model,
          requestedModel: model,
        });
      }
    }

    await rebuildUsageDailyDay(day, { db });

    const result = await db.execute<{
      organization_numeric_id: number | null;
      user_numeric_id: number | null;
    }>(sql`
      SELECT organization_numeric_id, user_numeric_id FROM usage_daily ORDER BY ctid
    `);
    const stored = result.rows.map(row => [row.organization_numeric_id, row.user_numeric_id]);
    expect(stored).toHaveLength(16);
    expect(stored.filter((_, index) => index % 2 === 0)).toEqual([
      [null, 4],
      [null, 7],
      [null, 9],
      [null, null],
      [1, 2],
      [1, 3],
      [2, 1],
      [2, 5],
    ]);
    expect(stored[0]).toEqual(stored[1]);
  });

  test('records a complete day without usage with no rows', async () => {
    await recordDay('2026-11-10');

    const build = await rebuildUsageDailyDay('2026-11-10', { db });

    expect(build.rows).toBe(0);
    expect(await dailyRows()).toEqual([]);
    expect(await recordedDays()).toEqual([{ day: '2026-11-10', rows: 0, hoursBuiltAt: BUILT_AT }]);
  });

  test('throws and writes nothing when the day lacks an hour', async () => {
    const day = '2026-11-10';
    await recordDay(day, { skipHours: [17] });
    await insertUsageHourly({ hour: hourOf(day, 3), userNumericId: 1, inputTokens: 5 });

    await expect(rebuildUsageDailyDay(day, { db })).rejects.toThrow(
      'usage_hourly_hours does not have all 24 hours of 2026-11-10'
    );

    expect(await dailyRows()).toEqual([]);
    expect(await recordedDays()).toEqual([]);
    const [line] = jest.mocked(errorExceptInTest).mock.calls.at(-1) as [string];
    expect(JSON.parse(line)).toEqual({
      type: 'usage_daily_rollup_day_failed',
      day,
      durationMs: expect.any(Number),
      errorName: 'Error',
    });
  });

  test('keeps the rows of a built day when a rebuild fails for lack of hours', async () => {
    const day = '2026-11-10';
    await recordDay(day);
    await insertUsageHourly({ hour: hourOf(day, 3), userNumericId: 1, inputTokens: 5 });
    await rebuildUsageDailyDay(day, { db });
    await db.execute(
      sql`DELETE FROM usage_hourly_hours WHERE hour = ${hourOf(day, 17)}::timestamptz`
    );

    await expect(rebuildUsageDailyDay(day, { db })).rejects.toThrow();

    expect((await dailyRows()).map(row => row.inputTokens)).toEqual([5]);
    expect(await recordedDays()).toEqual([{ day, rows: 1, hoursBuiltAt: BUILT_AT }]);
  });

  describe('leaderboard_usage_daily', () => {
    const day = '2026-11-10';

    async function leaderboardRows() {
      const rows = await db
        .select({
          model: usage_model.usage_model,
          isUserByok: leaderboard_usage_daily.is_user_byok,
          inputTokens: leaderboard_usage_daily.input_tokens,
          outputTokens: leaderboard_usage_daily.output_tokens,
          cacheHitTokens: leaderboard_usage_daily.cache_hit_tokens,
          cost: leaderboard_usage_daily.cost_microdollars,
          requestCount: leaderboard_usage_daily.request_count,
          errorCount: leaderboard_usage_daily.error_count,
        })
        .from(leaderboard_usage_daily)
        .leftJoin(
          usage_model,
          eq(usage_model.usage_model_id, leaderboard_usage_daily.requested_model_id)
        )
        .orderBy(asc(usage_model.usage_model), asc(leaderboard_usage_daily.is_user_byok));
      return rows;
    }

    test('sums a day across users, organizations and free usage, and keeps BYOK apart', async () => {
      await recordDay(day);
      const usage = {
        hour: hourOf(day, 3),
        model: 'acme/model',
        requestedModel: 'acme/model',
        inputTokens: 10,
        outputTokens: 5,
        cacheHitTokens: 4,
        cost: 3,
        requestCount: 2,
        errorCount: 1,
      };
      await insertUsageHourly({ ...usage, userNumericId: 1 });
      await insertUsageHourly({ ...usage, userNumericId: 2, organizationNumericId: 7 });
      await insertUsageHourly({ ...usage, userNumericId: 2, isFree: true });
      await insertUsageHourly({ ...usage, userNumericId: 1, isUserByok: true });

      await rebuildUsageDailyDay(day, { db });

      const one = { model: 'acme/model', isUserByok: true };
      expect(await leaderboardRows()).toEqual([
        {
          ...one,
          isUserByok: false,
          inputTokens: 30,
          outputTokens: 15,
          cacheHitTokens: 12,
          cost: 9,
          requestCount: 6,
          errorCount: 3,
        },
        {
          ...one,
          inputTokens: 10,
          outputTokens: 5,
          cacheHitTokens: 4,
          cost: 3,
          requestCount: 2,
          errorCount: 1,
        },
      ]);
    });

    test('replaces a day that is built again', async () => {
      await recordDay(day);
      await insertUsageHourly({ hour: hourOf(day, 3), requestedModel: 'acme/a', inputTokens: 5 });
      await rebuildUsageDailyDay(day, { db });
      await insertUsageHourly({ hour: hourOf(day, 4), requestedModel: 'acme/a', inputTokens: 6 });

      await rebuildUsageDailyDay(day, { db });

      expect(await leaderboardRows()).toMatchObject([{ model: 'acme/a', inputTokens: 11 }]);
    });

    test('has the day built again when it is missing or from another daily build', async () => {
      await recordDay(day);
      await rebuildUsageDailyDay(day, { db });
      expect(await usageDailyDaysToBuild(db)).toEqual([]);

      await db.execute(sql`UPDATE usage_daily_days SET built_at = built_at + interval '1 second'`);
      expect(await usageDailyDaysToBuild(db)).toEqual([day]);
      await rebuildUsageDailyDay(day, { db });
      expect(await usageDailyDaysToBuild(db)).toEqual([]);

      await db
        .delete(leaderboard_usage_daily_days)
        .where(eq(leaderboard_usage_daily_days.day, day));
      expect(await usageDailyDaysToBuild(db)).toEqual([day]);
    });
  });

  describe('which days are to build', () => {
    test('are the complete days, newest first, and not the days missing an hour', async () => {
      await recordDay('2026-11-08');
      await recordDay('2026-11-10');
      await recordDay('2026-11-09', { skipHours: [0] });
      await recordDay('2026-11-11', { skipHours: [23] });
      await recordDay('2026-11-12');

      expect(await usageDailyDaysToBuild(db)).toEqual(['2026-11-12', '2026-11-10', '2026-11-08']);
    });

    test('leaves out the days before the backfill start', async () => {
      await recordDay('2025-03-31');
      await recordDay('2025-04-01');

      expect(await usageDailyDaysToBuild(db)).toEqual(['2025-04-01']);
    });

    test('leaves out a built day until one of its hours is rebuilt', async () => {
      const day = '2026-11-10';
      await recordDay(day);
      await recordDay('2026-11-09');
      await rebuildUsageDailyDay(day, { db });
      expect(await usageDailyDaysToBuild(db)).toEqual(['2026-11-09']);

      await db.execute(sql`
        UPDATE usage_hourly_hours SET built_at = ${LATER_BUILT_AT}::timestamptz
        WHERE hour = ${hourOf(day, 9)}::timestamptz
      `);

      expect(await usageDailyDaysToBuild(db)).toEqual([day, '2026-11-09']);
    });
  });

  test('rebuilds a day whose hour was rebuilt later, replacing its rows', async () => {
    const day = '2026-11-10';
    await recordDay(day);
    await insertUsageHourly({ hour: hourOf(day, 4), userNumericId: 1, inputTokens: 10 });
    await insertUsageHourly({ hour: hourOf(day, 5), userNumericId: 2, inputTokens: 20 });
    const first = await buildUsageDailyDays({ db, deadline: Date.now() + 60_000 });
    expect(first.built).toEqual([{ day, rows: 2, durationMs: expect.any(Number) }]);

    // Hour 4 is rebuilt with other rows and a later built_at.
    await db.execute(sql`DELETE FROM usage_hourly WHERE hour = ${hourOf(day, 4)}::timestamptz`);
    await insertUsageHourly({ hour: hourOf(day, 4), userNumericId: 1, inputTokens: 15 });
    await insertUsageHourly({ hour: hourOf(day, 4), userNumericId: 3, inputTokens: 30 });
    await db.execute(sql`
      UPDATE usage_hourly_hours SET built_at = ${LATER_BUILT_AT}::timestamptz
      WHERE hour = ${hourOf(day, 4)}::timestamptz
    `);

    const second = await buildUsageDailyDays({ db, deadline: Date.now() + 60_000 });

    expect(second).toEqual({
      built: [{ day, rows: 3, durationMs: expect.any(Number) }],
      failed: [],
      remaining: [],
      stoppedBy: null,
      durationMs: expect.any(Number),
    });
    expect((await dailyRows()).map(row => [row.userNumericId, row.inputTokens])).toEqual([
      [1, 15],
      [2, 20],
      [3, 30],
    ]);
    expect(await recordedDays()).toEqual([{ day, rows: 3, hoursBuiltAt: LATER_BUILT_AT }]);
    expect(await usageDailyDaysToBuild(db)).toEqual([]);

    const third = await buildUsageDailyDays({ db, deadline: Date.now() + 60_000 });
    expect(third.built).toEqual([]);
    expect(await dailyRows()).toHaveLength(3);
  });

  test('does not touch the rows of other days when rebuilding one', async () => {
    await recordDay('2026-11-09');
    await recordDay('2026-11-10');
    await insertUsageHourly({ hour: hourOf('2026-11-09', 1), userNumericId: 1, inputTokens: 1 });
    await insertUsageHourly({ hour: hourOf('2026-11-10', 1), userNumericId: 1, inputTokens: 2 });
    await rebuildUsageDailyDay('2026-11-09', { db });
    await rebuildUsageDailyDay('2026-11-10', { db });

    await rebuildUsageDailyDay('2026-11-10', { db });

    expect((await dailyRows()).map(row => [row.day, row.inputTokens])).toEqual([
      ['2026-11-09', 1],
      ['2026-11-10', 2],
    ]);
  });

  test('builds the days newest first, across a month boundary', async () => {
    await recordDay('2026-10-31');
    await recordDay('2026-11-01');
    await recordDay('2026-11-02');
    await insertUsageHourly({ hour: hourOf('2026-10-31', 23), userNumericId: 1, inputTokens: 1 });
    await insertUsageHourly({ hour: hourOf('2026-11-01', 0), userNumericId: 1, inputTokens: 2 });

    const summary = await buildUsageDailyDays({ db, deadline: Date.now() + 60_000 });

    expect(summary).toEqual({
      built: [
        { day: '2026-11-02', rows: 0, durationMs: expect.any(Number) },
        { day: '2026-11-01', rows: 1, durationMs: expect.any(Number) },
        { day: '2026-10-31', rows: 1, durationMs: expect.any(Number) },
      ],
      failed: [],
      remaining: [],
      stoppedBy: null,
      durationMs: expect.any(Number),
    });
    expect((await dailyRows()).map(row => [row.day, row.inputTokens])).toEqual([
      ['2026-10-31', 1],
      ['2026-11-01', 2],
    ]);
    expect((await recordedDays()).map(row => row.day)).toEqual([
      '2026-10-31',
      '2026-11-01',
      '2026-11-02',
    ]);
  });

  test('does not build days missing an hour', async () => {
    await recordDay('2026-11-10', { skipHours: [8] });
    await insertUsageHourly({ hour: hourOf('2026-11-10', 3), userNumericId: 1, inputTokens: 1 });

    const summary = await buildUsageDailyDays({ db, deadline: Date.now() + 60_000 });

    expect(summary).toMatchObject({ built: [], failed: [], remaining: [], stoppedBy: null });
    expect(await dailyRows()).toEqual([]);
    expect(await recordedDays()).toEqual([]);
  });

  test('stops starting new days once the deadline has passed', async () => {
    await recordDay('2026-11-09');
    await recordDay('2026-11-10');

    const summary = await buildUsageDailyDays({ db, deadline: Date.now() - 1 });

    expect(summary).toEqual({
      built: [],
      failed: [],
      remaining: ['2026-11-10', '2026-11-09'],
      stoppedBy: 'deadline',
      durationMs: expect.any(Number),
    });
    expect(await recordedDays()).toEqual([]);
  });

  test('reports the days left when the deadline passes partway through the run', async () => {
    await recordDay('2026-11-08');
    await recordDay('2026-11-09');
    await recordDay('2026-11-10');
    const realDb = db;
    let transactions = 0;
    const slowDb = {
      execute: realDb.execute.bind(realDb),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 1) jumpClockForward(120_000);
        return realDb.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageDailyDays({ db: slowDb, deadline: Date.now() + 60_000 });

    expect(summary.built.map(build => build.day)).toEqual(['2026-11-10']);
    expect(summary.remaining).toEqual(['2026-11-09', '2026-11-08']);
    expect(summary.stoppedBy).toBe('deadline');
  });

  describe('the minimum budget to start a day', () => {
    const FROZEN_NOW = Date.parse('2026-12-01T00:00:00.000Z');

    beforeEach(async () => {
      await recordDay('2026-11-09');
      await recordDay('2026-11-10');
      jest.spyOn(Date, 'now').mockReturnValue(FROZEN_NOW);
    });

    test('does not start a day when less than it remains before the deadline', async () => {
      const summary = await buildUsageDailyDays({
        db,
        deadline: FROZEN_NOW + MIN_DAY_START_BUDGET_MS - 1,
      });

      expect(summary).toMatchObject({
        built: [],
        failed: [],
        remaining: ['2026-11-10', '2026-11-09'],
        stoppedBy: 'insufficient_budget',
      });
      expect(await recordedDays()).toEqual([]);
    });

    test('starts a day when at least it remains before the deadline', async () => {
      const summary = await buildUsageDailyDays({
        db,
        deadline: FROZEN_NOW + MIN_DAY_START_BUDGET_MS,
      });

      expect(summary.built.map(build => build.day)).toEqual(['2026-11-10', '2026-11-09']);
      expect(summary.remaining).toEqual([]);
      expect(summary.stoppedBy).toBeNull();
    });
  });

  test('a failed day is reported and does not stop older days from being built', async () => {
    await recordDay('2026-11-08');
    await recordDay('2026-11-09');
    await recordDay('2026-11-10');
    await insertUsageHourly({ hour: hourOf('2026-11-09', 1), userNumericId: 1, inputTokens: 1 });
    let transactions = 0;
    const flakyDb = {
      execute: db.execute.bind(db),
      transaction: ((callback: Parameters<DrizzleDatabase['transaction']>[0]) => {
        transactions++;
        if (transactions === 1) throw new Error('Failed query');
        return db.transaction(callback);
      }) as DrizzleDatabase['transaction'],
    } as unknown as DrizzleDatabase;

    const summary = await buildUsageDailyDays({ db: flakyDb, deadline: Date.now() + 60_000 });

    expect(summary.failed).toEqual(['2026-11-10']);
    expect(summary.built.map(build => build.day)).toEqual(['2026-11-09', '2026-11-08']);
    expect(summary.remaining).toEqual([]);
    expect(summary.stoppedBy).toBeNull();
    expect((await recordedDays()).map(row => row.day)).toEqual(['2026-11-08', '2026-11-09']);
    expect(await usageDailyDaysToBuild(db)).toEqual(['2026-11-10']);
  });

  test('rebuilding a day whose usage_daily_days row was deleted does not duplicate its rows', async () => {
    const day = '2026-11-10';
    await recordDay(day);
    await insertUsageHourly({ hour: hourOf(day, 3), userNumericId: 1, inputTokens: 5 });
    await insertUsageHourly({ hour: hourOf(day, 4), userNumericId: 2, inputTokens: 7 });
    await rebuildUsageDailyDay(day, { db });
    const built = await dailyRows();
    expect(built).toHaveLength(2);

    await db.delete(usage_daily_days).where(eq(usage_daily_days.day, day));
    await rebuildUsageDailyDay(day, { db });

    expect(await dailyRows()).toEqual(built);
    expect(await recordedDays()).toEqual([{ day, rows: 2, hoursBuiltAt: BUILT_AT }]);
  });

  test('concurrent rebuilds of the same day leave one copy of its rows', async () => {
    const day = '2026-11-10';
    await recordDay(day);
    await insertUsageHourly({ hour: hourOf(day, 3), userNumericId: 1, inputTokens: 5 });

    await Promise.all([
      rebuildUsageDailyDay(day, { db }),
      rebuildUsageDailyDay(day, { db }),
      rebuildUsageDailyDay(day, { db }),
    ]);

    expect((await dailyRows()).map(row => row.inputTokens)).toEqual([5]);
    expect(await recordedDays()).toEqual([{ day, rows: 1, hoursBuiltAt: BUILT_AT }]);
  });

  describe('a day lock shared by hourly writes and daily builds', () => {
    const dayLockKey = (day: string) =>
      sql`hashtext('usage_daily'), (${day}::date - '1970-01-01'::date)`;

    /** Opens a transaction that runs `statements` and stays open until `release` is called. */
    function holdTransaction(statements: ReturnType<typeof sql>[]) {
      let release = () => {};
      const released = new Promise<void>(resolve => (release = resolve));
      let markHeld = () => {};
      const held = new Promise<void>(resolve => (markHeld = resolve));
      const done = db.transaction(async tx => {
        for (const statement of statements) await tx.execute(statement);
        markHeld();
        await released;
      });
      return { held, release, done };
    }

    async function waitForBlockedAdvisoryLock() {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await db.execute<{ waiting: number }>(
          sql`SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
        );
        if (result.rows[0].waiting > 0) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('nothing waited for the day lock');
    }

    test('an hourly write waits for a daily build of its day, then lands after it', async () => {
      const day = '2026-11-10';
      await recordDay(day);
      await rebuildUsageDailyDay(day, { db });

      const dailyBuild = holdTransaction([sql`SELECT pg_advisory_xact_lock(${dayLockKey(day)})`]);
      await dailyBuild.held;
      const hourly = rebuildUsageHourlyHour(hourOf(day, 5), { db });
      await waitForBlockedAdvisoryLock();
      dailyBuild.release();
      await dailyBuild.done;
      await hourly;

      expect(await usageDailyDaysToBuild(db)).toEqual([day]);
    });

    test('a late write while publishing an hour stays pending after the day lock is released', async () => {
      const day = '2026-11-10';
      const hour = hourOf(day, 5);
      await db.insert(usage_hourly_late_arrivals).values({ hour });
      const blocker = holdTransaction([sql`SELECT pg_advisory_xact_lock(${dayLockKey(day)})`]);
      await blocker.held;
      const building = rebuildUsageHourlyHour(hour, { db });
      try {
        await waitForBlockedAdvisoryLock();
        await db.insert(usage_hourly_late_arrivals).values({ hour });
      } finally {
        blocker.release();
        await blocker.done;
      }
      expect(await building).toMatchObject({ rows: 0 });
      expect(await db.select().from(usage_hourly_late_arrivals)).toMatchObject([
        { claim_id: null },
      ]);
    });

    test('a daily build waits for an hourly write of its day in flight, then reads it', async () => {
      const day = '2026-11-10';
      await recordDay(day);
      await insertUsageHourly({ hour: hourOf(day, 3), userNumericId: 1, inputTokens: 10 });
      await rebuildUsageDailyDay(day, { db });

      const hourlyWrite = holdTransaction([
        sql`SELECT pg_advisory_xact_lock_shared(${dayLockKey(day)})`,
        sql`UPDATE usage_hourly SET input_tokens = 100 WHERE hour = ${hourOf(day, 3)}::timestamptz`,
        sql`UPDATE usage_hourly_hours SET built_at = clock_timestamp() WHERE hour = ${hourOf(day, 3)}::timestamptz`,
      ]);
      await hourlyWrite.held;
      const daily = rebuildUsageDailyDay(day, { db });
      await waitForBlockedAdvisoryLock();
      hourlyWrite.release();
      await hourlyWrite.done;
      await daily;

      expect((await dailyRows()).map(row => row.inputTokens)).toEqual([100]);
      expect(await usageDailyDaysToBuild(db)).toEqual([]);
    });
  });
});
