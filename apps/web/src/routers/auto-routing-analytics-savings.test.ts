import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';

import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { organization_memberships } from '@kilocode/db/schema';
import type { StaffAdmission } from '@kilocode/web-shared/lib/admin/admin-guard';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, requireStaffAuthority } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { getCachedSavingsBaselines } from '@/lib/auto-routing-analytics/savings-baseline-cache';
import { readSavingsCoverage, savingsRead } from '@/lib/auto-routing-analytics/savings-row-source';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { resolveNumericIds } from '@/lib/usage-analytics/query';
import { isSalesDemoScope } from '@/lib/usage-analytics/read';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  insertRoutingUsageHourly,
  insertUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { autoRoutingAnalyticsRouter } from './auto-routing-analytics-router';
import {
  DailySavingsInputSchema,
  SavingsInputSchema,
  type SavingsBreakdownOutput,
} from './auto-routing-analytics-schemas';

jest.mock('@/lib/auto-routing-analytics/savings-baseline-cache');
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/trpc/init'),
  requireStaffAuthority: jest.fn(),
}));
jest.mock('@/lib/auto-routing-analytics/savings-row-source', () => {
  const actual: {
    readSavingsCoverage: typeof readSavingsCoverage;
    savingsRead: typeof savingsRead;
  } = jest.requireActual('@/lib/auto-routing-analytics/savings-row-source');
  return {
    ...actual,
    readSavingsCoverage: jest.fn(actual.readSavingsCoverage),
    savingsRead: jest.fn(actual.savingsRead),
  };
});
// `queryUsage` resolves numeric ids in its snapshot first, so a test can change
// the database after the read's snapshot is taken and before its statement runs.
jest.mock('@/lib/usage-analytics/query', () => {
  const actual: { resolveNumericIds: typeof resolveNumericIds } = jest.requireActual(
    '@/lib/usage-analytics/query'
  );
  return { ...actual, resolveNumericIds: jest.fn(actual.resolveNumericIds) };
});
// The savings router passes this mock into planning; its default remains the real lookup.
jest.mock('@/lib/usage-analytics/read', () => {
  const actual: { isSalesDemoScope: typeof isSalesDemoScope } = jest.requireActual(
    '@/lib/usage-analytics/read'
  );
  return { ...actual, isSalesDemoScope: jest.fn(actual.isSalesDemoScope) };
});

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

const createCaller = createCallerFactory(autoRoutingAnalyticsRouter);
const NOW = '2026-12-06T12:30:00.000Z';
const BUILT_UNTIL = '2026-12-06T12:00:00.000Z';
const DAY_5_10 = '2026-12-05T10:00:00.000Z';
const WINDOW = { startDate: '2026-12-05T00:00:00.000Z', endDate: '2026-12-07T00:00:00.000Z' };
const FEATURE = 'implementation/feature_development';

const subtasks = Object.fromEntries(
  TAXONOMY_ROUTE_KEYS.map(route => [
    route,
    route === FEATURE ? { model: 'm', variant: null, accuracy: 0.8, avgCostUsd: 0.05 } : null,
  ])
) as SavingsBaseline['subtasks'];
const efficient = {
  model: 'm',
  router: 'efficient' as const,
  benchmarkVersion: 'v1',
  minAccuracy: 0.7,
  subtasks,
};

let user: TestUser;
let other: TestUser;

async function recordRoutingHours(from: string, to: string, version: number) {
  await db.execute(sql`
    INSERT INTO auto_routing_usage_hourly_hours
      (hour, rows, general_usage_built_at, general_usage_matches, build_version)
    SELECT hour, 0, built_at, true, ${version}::integer
    FROM usage_hourly_hours
    WHERE hour >= ${from}::timestamptz AND hour < ${to}::timestamptz
    ON CONFLICT (hour) DO UPDATE SET build_version = excluded.build_version
  `);
}

function answers(overrides: Partial<RoutingUsageHourlyFixture>) {
  return insertRoutingUsageHourly({
    hour: DAY_5_10,
    userNumericId: user.user_numeric_id as number,
    autoModel: 'kilo-auto/efficient',
    subtaskType: SUBTASK_TYPE_CODES.feature_development,
    autoAnswerCount: 1,
    ...overrides,
  });
}

function dailySavings(input: Record<string, unknown> = {}, as: TestUser = user) {
  return createCaller({ user: as }).getDailySavings({ ...WINDOW, ...input });
}

async function answerCount(input: Record<string, unknown>, as: TestUser = user) {
  const { cells } = await dailySavings(input, as);
  return cells.reduce((sum, cell) => sum + (cell.answerCount ?? 0), 0);
}

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
  clearUsageCoverageCacheForTest();
  const actualRead = jest.requireActual<{ isSalesDemoScope: typeof isSalesDemoScope }>(
    '@/lib/usage-analytics/read'
  );
  jest.mocked(isSalesDemoScope).mockReset().mockImplementation(actualRead.isSalesDemoScope);
  jest.mocked(readSavingsCoverage).mockClear();
  jest
    .mocked(getCachedSavingsBaselines)
    .mockReset()
    .mockResolvedValue({ status: 'ok', baselines: { efficient, frontier: null } });
  jest
    .mocked(requireStaffAuthority)
    .mockReset()
    .mockRejectedValue(new TRPCError({ code: 'FORBIDDEN', message: 'MFA_REQUIRED' }));
  await recordUsageHours('2026-12-01T00:00:00.000Z', BUILT_UNTIL);
  // Every built hour has a routing build; Dec 5 10:00-12:00 and Dec 6 carry the measures.
  await recordRoutingHours('2026-12-01T00:00:00.000Z', BUILT_UNTIL, 1);
  await recordRoutingHours(DAY_5_10, '2026-12-05T12:00:00.000Z', 2);
  await recordRoutingHours('2026-12-06T00:00:00.000Z', BUILT_UNTIL, 2);
  user = await insertTestUser();
  other = await insertTestUser();
});

afterEach(() => {
  jest.restoreAllMocks();
  clearUsageCoverageCacheForTest();
});

describe('getDailySavings', () => {
  test('estimates built hours per day, subtask and router', async () => {
    await answers({ autoAnswerCount: 2, autoAnswerCost: 100_000 });
    await answers({ autoModel: 'kilo-auto/balanced', autoAnswerCost: 20_000 });
    await answers({ autoModel: 'kilo-auto/frontier', autoAnswerCost: 50_000 });
    await answers({ hour: '2026-12-06T03:00:00.000Z', autoAnswerCost: 80_000 });
    await answers({ hour: '2026-12-05T03:00:00.000Z', autoAnswerCount: 5, autoAnswerCost: 1 });
    await answers({ userNumericId: other.user_numeric_id as number, autoAnswerCount: 100 });

    const result = await dailySavings();

    expect(result.dataAvailableSince).toBe('2026-12-04T00:00:00.000Z');
    // Today counts its settled hours only.
    expect(result.days).toEqual([
      { day: '2026-12-05', coveredHours: 2, expectedHours: 24, partial: true },
      { day: '2026-12-06', coveredHours: 12, expectedHours: 12, partial: false },
    ]);
    const cell = (day: string, router: string, figures: (number | null)[]) => ({
      day,
      subtask: FEATURE,
      router,
      answerCount: figures[0],
      billedCostMicrodollars: figures[1],
      baselineCostMicrodollars: figures[2],
      savingsMicrodollars: figures[3],
      cumulativeSavingsMicrodollars: figures[4],
    });
    expect(result.cells).toEqual([
      cell('2026-12-05', 'efficient', [3, 120_000, 150_000, 30_000, 30_000]),
      cell('2026-12-06', 'efficient', [1, 80_000, 50_000, -30_000, 0]),
      cell('2026-12-05', 'frontier', [1, 50_000, null, null, null]),
      cell('2026-12-06', 'frontier', [0, 0, null, null, null]),
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(50_000);
    expect(result.baselines).toEqual([
      {
        router: 'efficient',
        benchmarkVersion: 'v1',
        minAccuracy: 0.7,
        subtasks: [{ subtask: FEATURE, accuracy: 0.8, costPerAnswerMicrodollars: 50_000 }],
      },
    ]);
    expect(result.baselineUnavailableReason).toBeNull();
  });

  test('reads only the authorized scope, and filters narrow answers only', async () => {
    const orgC = await createTestOrganization('Savings C', other.id, 0);
    await db
      .insert(organization_memberships)
      .values({ organization_id: orgC.id, kilo_user_id: user.id, role: 'member' });
    const inC = orgC.organization_numeric_id as number;
    await answers({ organizationNumericId: inC });
    await answers({ organizationNumericId: inC, userNumericId: other.user_numeric_id as number });
    await answers({ autoAnswerCount: 4 });

    await expect(answerCount({ organizationId: orgC.id })).resolves.toBe(1);
    await expect(answerCount({ organizationId: orgC.id, viewAs: 'org-wide' }, other)).resolves.toBe(
      2
    );
    await expect(answerCount({})).resolves.toBe(4);
    await expect(answerCount({ personalScope: 'include-orgs' })).resolves.toBe(5);
    const filtered = await dailySavings({ autoModels: ['kilo-auto/frontier'] });
    expect(filtered.cells).toEqual([]);
    expect(filtered.baselines).toEqual([expect.objectContaining({ router: 'efficient' })]);
  });

  test('a day without a covered hour has null daily figures and carries the cumulative', async () => {
    await recordRoutingHours('2026-12-04T05:00:00.000Z', '2026-12-04T06:00:00.000Z', 2);
    await recordRoutingHours(DAY_5_10, '2026-12-05T12:00:00.000Z', 1);
    await answers({ hour: '2026-12-04T05:00:00.000Z', autoAnswerCost: 20_000 });
    await answers({ hour: '2026-12-06T03:00:00.000Z', autoAnswerCost: 80_000 });

    const { cells } = await dailySavings({ startDate: '2026-12-04T00:00:00.000Z' });

    expect(
      cells.map(cell => [
        cell.answerCount,
        cell.savingsMicrodollars,
        cell.cumulativeSavingsMicrodollars,
      ])
    ).toEqual([
      [1, 30_000, 30_000],
      [null, null, 30_000],
      [1, -30_000, 0],
    ]);
  });

  test('a window starting before the savings start covers and reads no hour before it', async () => {
    // Coverage starts before the savings cutoff, so the hour just before the savings start,
    // Dec 3 23:00, can be verified.
    await recordRoutingHours('2026-12-03T05:00:00.000Z', '2026-12-03T08:00:00.000Z', 2);
    await recordRoutingHours('2026-12-03T23:00:00.000Z', '2026-12-04T00:00:00.000Z', 2);
    await recordRoutingHours('2026-12-04T05:00:00.000Z', '2026-12-04T06:00:00.000Z', 2);
    await answers({ hour: '2026-12-03T05:00:00.000Z', autoAnswerCount: 7 });
    await answers({ hour: '2026-12-03T23:00:00.000Z', autoAnswerCount: 4 });
    await answers({ hour: '2026-12-04T05:00:00.000Z', autoAnswerCount: 2 });

    const result = await dailySavings({ startDate: '2026-12-03T00:00:00.000Z' });

    expect(result.dataAvailableSince).toBe('2026-12-04T00:00:00.000Z');
    expect(result.days.map(day => [day.day, day.coveredHours, day.expectedHours])).toEqual([
      ['2026-12-03', 0, 24],
      ['2026-12-04', 1, 24],
      ['2026-12-05', 2, 24],
      ['2026-12-06', 12, 12],
    ]);
    expect(result.cells.map(cell => [cell.day, cell.answerCount])).toEqual([
      ['2026-12-03', null],
      ['2026-12-04', 2],
      ['2026-12-05', 0],
      ['2026-12-06', 0],
    ]);
  });

  test('a savings start mid-day after a gap reads no answer before it on that day', async () => {
    // Dec 5 05:00, 06:00 and 08:00 carry the measures, and a gap at 07:00 moves the savings
    // start to 08:00. The gap hour has no routing build, so 06:00 is the closest verified hour
    // before the savings start.
    await recordRoutingHours('2026-12-05T05:00:00.000Z', '2026-12-05T07:00:00.000Z', 2);
    await recordRoutingHours('2026-12-05T08:00:00.000Z', '2026-12-05T09:00:00.000Z', 2);
    await db.execute(
      sql`DELETE FROM auto_routing_usage_hourly_hours WHERE hour = '2026-12-05T07:00:00.000Z'`
    );
    await answers({ hour: '2026-12-05T05:00:00.000Z', autoAnswerCount: 7, autoAnswerCost: 70_000 });
    await answers({ hour: '2026-12-05T06:00:00.000Z', autoAnswerCount: 5, autoAnswerCost: 50_000 });
    await answers({ hour: '2026-12-05T08:00:00.000Z', autoAnswerCount: 3, autoAnswerCost: 30_000 });
    await answers({ autoAnswerCount: 2, autoAnswerCost: 40_000 });

    const result = await dailySavings();

    expect(result.dataAvailableSince).toBe('2026-12-05T08:00:00.000Z');
    // 08:00, 10:00 and 11:00 are covered.
    expect(result.days.map(day => [day.day, day.coveredHours, day.expectedHours])).toEqual([
      ['2026-12-05', 3, 24],
      ['2026-12-06', 12, 12],
    ]);
    expect(
      result.cells
        .filter(cell => cell.day === '2026-12-05' && cell.router === 'efficient')
        .map(cell => [cell.answerCount, cell.billedCostMicrodollars, cell.savingsMicrodollars])
    ).toEqual([[5, 70_000, 180_000]]);
  });

  test('a window of live hours only has no days but reports the savings start', async () => {
    // Today has no built hour yet.
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-07T05:30:00.000Z'));
    await answers({ hour: '2026-12-07T03:00:00.000Z', autoAnswerCost: 80_000 });
    const today = { startDate: '2026-12-07T00:00:00.000Z', endDate: '2026-12-08T00:00:00.000Z' };

    await expect(dailySavings(today)).resolves.toEqual({
      dataAvailableSince: '2026-12-04T00:00:00.000Z',
      days: [],
      cells: [],
      notEstimatedCostMicrodollars: 0,
      baselines: [],
      baselineUnavailableReason: null,
    });
    expect(getCachedSavingsBaselines).not.toHaveBeenCalled();
  });

  test('a window after now has no days but reports the savings start', async () => {
    const later = { startDate: '2026-12-10T00:00:00.000Z', endDate: '2026-12-11T00:00:00.000Z' };
    const org = await createTestOrganization('Org', user.id, 0);

    for (const scope of [{}, { organizationId: org.id, viewAs: 'org-wide' }]) {
      await expect(dailySavings({ ...later, ...scope })).resolves.toEqual({
        dataAvailableSince: '2026-12-04T00:00:00.000Z',
        days: [],
        cells: [],
        notEstimatedCostMicrodollars: 0,
        baselines: [],
        baselineUnavailableReason: null,
      });
    }
    expect(getCachedSavingsBaselines).not.toHaveBeenCalled();
  });

  test('a failing read returns and logs no upstream text', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const actual = jest.requireActual<{ savingsRead: typeof savingsRead }>(
      '@/lib/auto-routing-analytics/savings-row-source'
    );
    jest.mocked(savingsRead).mockImplementationOnce((window, start) => ({
      ...actual.savingsRead(window, start),
      // PostgreSQL echoes the value in its error: invalid input syntax for type integer: "secret".
      statement: () => sql`SELECT CAST('secret' AS integer)`,
    }));

    await expect(dailySavings()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Usage data temporarily unavailable',
    });
    const logged = error.mock.calls.map(args => args.map(String).join(' '));
    expect(logged).toEqual([expect.stringContaining('"queryLabel":"daily_savings"')]);
    expect(logged.join('\n')).not.toContain('secret');
    expect(logged.join('\n')).not.toContain('invalid input syntax');
  });

  test('a scope that matches nothing reads its coverage on its own, and masks a failure', async () => {
    const org = await createTestOrganization('Savings empty', user.id, 0);
    const empty = { organizationId: org.id, viewAs: 'org-wide', userIds: ['missing-user'] };
    await answers({ organizationNumericId: org.organization_numeric_id as number });

    const result = await dailySavings(empty);
    expect(result.cells).toEqual([]);
    expect(result.days.map(day => [day.day, day.coveredHours])).toEqual([
      ['2026-12-05', 2],
      ['2026-12-06', 12],
    ]);
    expect(readSavingsCoverage).toHaveBeenCalledTimes(1);

    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(readSavingsCoverage).mockRejectedValueOnce(new Error('SELECT secret FROM hours'));
    await expect(dailySavings(empty)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Usage data temporarily unavailable',
    });
    const logged = error.mock.calls.map(args => args.map(String).join(' '));
    expect(logged).toEqual([expect.stringContaining('"queryLabel":"daily_savings_coverage"')]);
    expect(logged.join('\n')).not.toContain('secret');
  });

  describe('an hour changing verification while the read runs', () => {
    const DAY_5_08 = '2026-12-05T08:00:00.000Z';

    const actualCoverage = jest.requireActual<{
      readSavingsCoverage: typeof readSavingsCoverage;
    }>('@/lib/auto-routing-analytics/savings-row-source').readSavingsCoverage;

    afterEach(() => {
      jest.mocked(readSavingsCoverage).mockReset().mockImplementation(actualCoverage);
    });

    /**
     * Runs `change` on another connection once the next read has taken its snapshot. A
     * separate coverage read, which the router must not make, would start only after it.
     */
    function changeDuringRead(change: () => Promise<unknown>) {
      const actual = jest.requireActual<{ resolveNumericIds: typeof resolveNumericIds }>(
        '@/lib/usage-analytics/query'
      );
      const changed = new Promise<void>((resolve, reject) => {
        jest.mocked(resolveNumericIds).mockImplementationOnce(async (tx, ids) => {
          const resolved = await actual.resolveNumericIds(tx, ids);
          await change().then(
            () => resolve(),
            (error: unknown) => {
              reject(error);
              throw error;
            }
          );
          return resolved;
        });
      });
      changed.catch(() => undefined);
      jest.mocked(readSavingsCoverage).mockImplementationOnce(async (...args) => {
        await changed;
        return actualCoverage(...args);
      });
    }

    async function day5() {
      const result = await dailySavings();
      const day = result.days.find(entry => entry.day === '2026-12-05');
      const answered = result.cells
        .filter(cell => cell.day === '2026-12-05')
        .reduce((sum, cell) => sum + (cell.answerCount ?? 0), 0);
      return { coveredHours: day?.coveredHours, answered };
    }

    test('an hour entering is in neither the coverage nor the answers of that read', async () => {
      await answers({ hour: DAY_5_08, autoAnswerCount: 3 });
      await answers({ autoAnswerCount: 1 });
      changeDuringRead(() => recordRoutingHours(DAY_5_08, '2026-12-05T09:00:00.000Z', 2));

      await expect(day5()).resolves.toEqual({ coveredHours: 2, answered: 1 });
      await expect(day5()).resolves.toEqual({ coveredHours: 3, answered: 4 });
      expect(jest.mocked(readSavingsCoverage).mock.calls.length).toBe(0);
    });

    test('an hour leaving is in both the coverage and the answers of that read', async () => {
      await answers({ autoAnswerCount: 3 });
      await answers({ hour: '2026-12-05T11:00:00.000Z', autoAnswerCount: 1 });
      changeDuringRead(() => recordRoutingHours(DAY_5_10, '2026-12-05T11:00:00.000Z', 1));

      await expect(day5()).resolves.toEqual({ coveredHours: 2, answered: 4 });
      await expect(day5()).resolves.toEqual({ coveredHours: 1, answered: 1 });
      expect(jest.mocked(readSavingsCoverage).mock.calls.length).toBe(0);
    });
  });

  test('returns billed figures with a reason when the baseline is unavailable', async () => {
    jest
      .mocked(getCachedSavingsBaselines)
      .mockResolvedValue({ status: 'unavailable', reason: 'coverage' });
    await answers({ autoAnswerCount: 2, autoAnswerCost: 100_000 });

    const result = await dailySavings();

    expect(result.cells[0]).toMatchObject({
      answerCount: 2,
      billedCostMicrodollars: 100_000,
      savingsMicrodollars: null,
      cumulativeSavingsMicrodollars: null,
    });
    expect(result.notEstimatedCostMicrodollars).toBe(100_000);
    expect(result.baselines).toEqual([]);
    expect(result.baselineUnavailableReason).toBe('coverage');
  });

  test('a sales demo organization reads as empty without reading a baseline', async () => {
    const demo = await createTestOrganization('Demo', user.id, 0);
    await db.execute(
      sql`UPDATE organizations SET settings = jsonb_build_object('is_sales_demo', true) WHERE id = ${demo.id}`
    );
    await answers({ organizationNumericId: demo.organization_numeric_id as number });

    await expect(
      dailySavings({ organizationId: demo.id, viewAs: 'org-wide' })
    ).resolves.toMatchObject({ days: [], cells: [], baselines: [], dataAvailableSince: null });
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-07T05:30:00.000Z'));
    await expect(
      dailySavings({
        organizationId: demo.id,
        viewAs: 'org-wide',
        startDate: '2026-12-07T00:00:00.000Z',
        endDate: '2026-12-08T00:00:00.000Z',
      })
    ).resolves.toMatchObject({ days: [], cells: [], dataAvailableSince: null });
    await expect(
      dailySavings({
        organizationId: demo.id,
        viewAs: 'org-wide',
        startDate: '2026-12-10T00:00:00.000Z',
        endDate: '2026-12-11T00:00:00.000Z',
      })
    ).resolves.toMatchObject({ days: [], cells: [], dataAvailableSince: null });
    expect(getCachedSavingsBaselines).not.toHaveBeenCalled();
  });
});

describe('getDailySavings baseline model', () => {
  type Savings = Awaited<ReturnType<typeof dailySavings>>;
  let admin: TestUser;

  /** The response as it goes over the wire: tRPC sends plain JSON, without a transformer. */
  const wire = (result: Savings): Savings => JSON.parse(JSON.stringify(result));
  const withoutModel = (result: Savings) => ({
    ...result,
    baselines: result.baselines.map(({ model: _model, ...baseline }) => baseline),
  });
  /** Each baseline's model, or `absent` when the key is missing, checked on the wire as well. */
  const models = (result: Savings) => {
    const read = (savings: Savings) =>
      savings.baselines.map(baseline => ('model' in baseline ? baseline.model : 'absent'));
    expect(read(wire(result))).toEqual(read(result));
    return read(result);
  };
  const admitStaff = () =>
    jest.mocked(requireStaffAuthority).mockImplementation(async (ctx): Promise<StaffAdmission> => ({
      user: ctx.user,
      stepUp: { status: 'absent' },
      decision: null,
    }));

  /** One shared cache value, frozen so a mutation by any read throws. */
  function warmCache() {
    const cached = {
      status: 'ok' as const,
      baselines: { efficient: structuredClone(efficient), frontier: null },
    };
    Object.freeze(cached.baselines.efficient.subtasks);
    Object.freeze(cached.baselines.efficient);
    Object.freeze(cached.baselines);
    Object.freeze(cached);
    jest.mocked(getCachedSavingsBaselines).mockResolvedValue(cached);
    return { cached, snapshot: structuredClone(cached) };
  }

  beforeEach(async () => {
    admin = await insertTestUser({ is_admin: true });
  });

  test('personal scope: only an admitted admin sees the model, in either order, from one warm cache', async () => {
    for (const owner of [user, admin]) {
      await answers({
        userNumericId: owner.user_numeric_id as number,
        autoAnswerCount: 2,
        autoAnswerCost: 40_000,
      });
    }
    const { cached, snapshot } = warmCache();
    admitStaff();

    for (const order of [
      [admin, user],
      [user, admin],
    ]) {
      const results = new Map<TestUser, Savings>();
      for (const caller of order) results.set(caller, await dailySavings({}, caller));
      const asAdmin = results.get(admin) as Savings;
      const asUser = results.get(user) as Savings;

      expect(models(asAdmin)).toEqual(['m']);
      expect(models(asUser)).toEqual(['absent']);
      expect(JSON.stringify(asUser)).not.toContain('"model"');
      expect(wire(withoutModel(asAdmin))).toEqual(wire(asUser));
      expect(asUser.cells.map(cell => cell.savingsMicrodollars)).toEqual([60_000, 0]);
    }
    expect(cached).toEqual(snapshot);
    expect(getCachedSavingsBaselines).toHaveBeenCalledTimes(4);
    expect(requireStaffAuthority).toHaveBeenCalledTimes(2);
    expect(requireStaffAuthority).toHaveBeenCalledWith(expect.objectContaining({ user: admin }), {
      actionClass: 'platform_read',
      target: { kind: 'none', id: null },
    });
  });

  test('organization scope: owner, admin and billing manager roles never see the model', async () => {
    const org = await createTestOrganization('Savings roles', user.id, 0);
    const orgAdmin = await insertTestUser();
    const billing = await insertTestUser();
    await db.insert(organization_memberships).values([
      { organization_id: org.id, kilo_user_id: orgAdmin.id, role: 'admin' },
      { organization_id: org.id, kilo_user_id: billing.id, role: 'billing_manager' },
      { organization_id: org.id, kilo_user_id: admin.id, role: 'owner' },
    ]);
    await answers({
      organizationNumericId: org.organization_numeric_id as number,
      autoAnswerCost: 20_000,
    });
    const { cached, snapshot } = warmCache();
    admitStaff();
    const orgWide = { organizationId: org.id, viewAs: 'org-wide' };

    const asStaff = await dailySavings(orgWide, admin);
    const asOwner = await dailySavings(orgWide, user);
    const asBilling = await dailySavings(orgWide, billing);
    const asOrgAdmin = await dailySavings({ organizationId: org.id }, orgAdmin);
    const asStaffAgain = await dailySavings(orgWide, admin);

    expect(models(asStaff)).toEqual(['m']);
    expect(asStaffAgain).toEqual(asStaff);
    for (const result of [asOwner, asBilling, asOrgAdmin]) {
      expect(models(result)).toEqual(['absent']);
    }
    expect(asOwner).toEqual(withoutModel(asStaff));
    expect(asBilling).toEqual(asOwner);
    expect(asOwner.cells[0]).toMatchObject({ answerCount: 1, savingsMicrodollars: 30_000 });
    expect(requireStaffAuthority).toHaveBeenCalledTimes(2);
    expect(cached).toEqual(snapshot);
  });

  test('an admin refused or failed by the staff admission sees no model, even as an organization owner', async () => {
    const org = await createTestOrganization('Savings staff', admin.id, 0);
    await answers({ organizationNumericId: org.organization_numeric_id as number });
    const orgWide = { organizationId: org.id, viewAs: 'org-wide' };

    const refused = await dailySavings(orgWide, admin);
    jest.mocked(requireStaffAuthority).mockRejectedValueOnce(new Error('admission read failed'));
    const failed = await dailySavings(orgWide, admin);
    admitStaff();
    const admitted = await dailySavings(orgWide, admin);

    expect(models(refused)).toEqual(['absent']);
    expect(failed).toEqual(refused);
    expect(models(admitted)).toEqual(['m']);
    expect(refused).toEqual(withoutModel(admitted));
    expect(refused.cells[0]).toMatchObject({ answerCount: 1, savingsMicrodollars: 50_000 });
  });

  test('an empty filtered window leaks no model', async () => {
    await answers({ autoAnswerCost: 100_000 });
    const filters = { autoModels: ['kilo-auto/frontier'] };
    admitStaff();

    const asUser = await dailySavings(filters, user);
    const asAdmin = await dailySavings(filters, admin);

    expect(asUser.cells).toEqual([]);
    expect(models(asUser)).toEqual(['absent']);
    expect(wire(asUser).baselines).toEqual([
      { router: 'efficient', benchmarkVersion: 'v1', minAccuracy: 0.7, subtasks: [] },
    ]);
    expect(models(asAdmin)).toEqual(['m']);
    expect(wire(asAdmin)).toEqual({
      ...wire(asUser),
      baselines: [{ ...wire(asUser).baselines[0], model: 'm' }],
    });
  });

  test('an admin calling with a token, as the MCP server does, never gets the model key', async () => {
    await answers({ userNumericId: admin.user_numeric_id as number, autoAnswerCost: 20_000 });
    const actual = jest.requireActual<{ requireStaffAuthority: typeof requireStaffAuthority }>(
      '@kilocode/web-shared/lib/trpc/init'
    );
    jest.mocked(requireStaffAuthority).mockImplementation(actual.requireStaffAuthority);
    const token = createCaller({
      user: admin,
      authViaToken: true,
      userBearerFamily: 'uts' as const,
      credential: 'human_bearer' as const,
    });

    const viaToken = await token.getDailySavings(WINDOW);
    admitStaff();
    const viaBrowser = await dailySavings({}, admin);

    expect(requireStaffAuthority).toHaveBeenCalledTimes(2);
    expect(models(viaToken)).toEqual(['absent']);
    expect(JSON.stringify(viaToken)).not.toContain('"model"');
    expect(models(viaBrowser)).toEqual(['m']);
    expect(wire(viaToken)).toEqual(wire(withoutModel(viaBrowser)));
    expect(viaToken.cells[0]).toMatchObject({ answerCount: 1, savingsMicrodollars: 30_000 });
  });

  test('a response without baselines skips the staff admission', async () => {
    jest
      .mocked(getCachedSavingsBaselines)
      .mockResolvedValue({ status: 'unavailable', reason: 'benchmark' });
    admitStaff();

    await expect(dailySavings({}, admin)).resolves.toMatchObject({
      baselines: [],
      baselineUnavailableReason: 'benchmark',
    });
    expect(requireStaffAuthority).not.toHaveBeenCalled();
  });
});

const DAY_6_03 = '2026-12-06T03:00:00.000Z';

function breakdown(input: Record<string, unknown>) {
  return createCaller({ user }).getSavingsBreakdown({ ...WINDOW, splitBy: 'mode', ...input });
}

/** A grouped cell: day, router, then answers, billed, baseline and savings. */
const cell = (
  day: string,
  router: string,
  [answerCount, billed, baseline, savings]: unknown[]
) => ({
  day,
  subtask: FEATURE,
  router,
  answerCount,
  billedCostMicrodollars: billed,
  baselineCostMicrodollars: baseline,
  savingsMicrodollars: savings,
});

type Cell = Omit<
  SavingsBreakdownOutput['totals']['cells'][number],
  'cumulativeSavingsMicrodollars'
>;
const key = (c: Cell) => `${c.day} ${c.subtask} ${c.router}`;
const figures = (c: Cell) =>
  [c.answerCount, c.billedCostMicrodollars, c.baselineCostMicrodollars, c.savingsMicrodollars].map(
    value => value ?? 0
  );

/** The groups add up to the totals for every day, subtask and router, and in not-estimated cost. */
function expectReconciled({ groups, totals }: SavingsBreakdownOutput) {
  const sums = new Map<string, number[]>();
  for (const c of groups.flatMap(group => group.cells)) {
    const sum = sums.get(key(c)) ?? [0, 0, 0, 0];
    sums.set(
      key(c),
      figures(c).map((value, i) => value + sum[i])
    );
  }
  const answered = totals.cells.filter(c => c.answerCount);
  expect(Object.fromEntries(sums)).toEqual(
    Object.fromEntries(answered.map(c => [key(c), figures(c)]))
  );
  expect(groups.reduce((sum, group) => sum + group.notEstimatedCostMicrodollars, 0)).toBe(
    totals.notEstimatedCostMicrodollars
  );
}

describe('getSavingsBreakdown', () => {
  /** Auto answers recorded with their Auto alias as the requested model, as the gateway records them. */
  const autoAnswers = (overrides: Partial<RoutingUsageHourlyFixture>) =>
    answers({ requestedModel: 'kilo-auto/efficient', ...overrides });

  beforeEach(async () => {
    await autoAnswers({ mode: 'code', model: 'm1', autoAnswerCount: 2, autoAnswerCost: 60_000 });
    await autoAnswers({ mode: 'ask', model: 'm2', autoAnswerCost: 70_000 });
    // Frontier has no baseline, so this answer is not estimated.
    await autoAnswers({ model: 'm1', autoModel: 'kilo-auto/frontier', autoAnswerCost: 30_000 });
    await autoAnswers({ hour: DAY_6_03, mode: 'code', model: 'm2', autoAnswerCost: 20_000 });
    // Uncovered hour: no group, no figure.
    await autoAnswers({
      hour: '2026-12-05T03:00:00.000Z',
      mode: 'orphan',
      model: 'm1',
      autoAnswerCount: 5,
      autoAnswerCost: 5,
    });
    // Usage without a confirmed Auto answer, such as a fallback, is not counted.
    await autoAnswers({
      hour: DAY_6_03,
      mode: 'fallback',
      model: 'm2',
      autoAnswerCount: 0,
      cost: 999,
    });
    await autoAnswers({
      userNumericId: other.user_numeric_id as number,
      mode: 'code',
      model: 'm3',
    });
  });

  test('splits by mode with unknown for a missing mode, omitting cells without answers', async () => {
    const result = await breakdown({});

    expect(result.dataAvailableSince).toBe('2026-12-04T00:00:00.000Z');
    expect(result.days.map(day => [day.day, day.coveredHours, day.partial])).toEqual([
      ['2026-12-05', 2, true],
      ['2026-12-06', 12, false],
    ]);
    expect(result.groups).toEqual([
      {
        label: 'code',
        billedCostMicrodollars: 80_000,
        notEstimatedCostMicrodollars: 0,
        cells: [
          cell('2026-12-05', 'efficient', [2, 60_000, 100_000, 40_000]),
          cell('2026-12-06', 'efficient', [1, 20_000, 50_000, 30_000]),
        ],
      },
      {
        label: 'ask',
        billedCostMicrodollars: 70_000,
        notEstimatedCostMicrodollars: 0,
        cells: [cell('2026-12-05', 'efficient', [1, 70_000, 50_000, -20_000])],
      },
      {
        label: 'unknown',
        billedCostMicrodollars: 30_000,
        notEstimatedCostMicrodollars: 30_000,
        cells: [cell('2026-12-05', 'frontier', [1, 30_000, null, null])],
      },
    ]);
    expectReconciled(result);
    expect(result.baselineUnavailableReason).toBeNull();
    // One statement reads the answers and the coverage.
    expect(readSavingsCoverage).not.toHaveBeenCalled();
  });

  test('browser and token callers keep the complete daily series above the MCP cap', async () => {
    for (let i = 0; i < 60; i++) {
      await autoAnswers({ mode: `mode-${i}`, autoAnswerCost: 10_000 });
    }
    const browser = await breakdown({});
    const token = await createCaller({
      user,
      authViaToken: true,
      userBearerFamily: 'uts',
      credential: 'human_bearer',
    }).getSavingsBreakdown({ ...WINDOW, splitBy: 'mode' });

    expect(Buffer.byteLength(JSON.stringify(browser))).toBeGreaterThan(16 * 1024);
    expect(browser.days).toHaveLength(2);
    expect(browser.groups).toHaveLength(63);
    expect(browser.groups.map(group => group.label)).toContain('mode-0');
    for (const group of browser.groups) expect(group).not.toHaveProperty('untrustedModeLabel');
    expect(browser.groups.flatMap(group => group.cells)).toHaveLength(64);
    expect(browser.totals.cells).toHaveLength(4);
    expectReconciled(browser);
    expect(browser).not.toHaveProperty('shorterWindowHint');
    expect(browser.totals).not.toHaveProperty('windowSavingsMicrodollars');
    expect(token).toEqual(browser);
  });

  test('totals equal getDailySavings for the same filters, which narrow both', async () => {
    for (const filters of [{}, { modes: ['code'] }, { models: ['m2'] }]) {
      const result = await breakdown(filters);
      const daily = await createCaller({ user }).getDailySavings({ ...WINDOW, ...filters });

      expect(result.days).toEqual(daily.days);
      expect(result.totals).toEqual({
        cells: daily.cells,
        notEstimatedCostMicrodollars: daily.notEstimatedCostMicrodollars,
      });
      expectReconciled(result);
    }
    const narrowed = await breakdown({ modes: ['code'] });
    expect(narrowed.groups.map(group => group.label)).toEqual(['code']);
    expect(narrowed.totals.cells.map(c => c.answerCount)).toEqual([2, 1]);
  });

  test('splits by served model, with the labels Usage reports for these Auto answers', async () => {
    // Usage reads usage_hourly separately. Mirror just the covered Auto answers for this user.
    for (const row of [
      { hour: DAY_5_10, mode: 'code', model: 'm1', requestCount: 2, cost: 60_000 },
      { hour: DAY_5_10, mode: 'ask', model: 'm2', requestCount: 1, cost: 70_000 },
      {
        hour: DAY_5_10,
        model: 'm1',
        autoModel: 'kilo-auto/frontier',
        requestCount: 1,
        cost: 30_000,
      },
      { hour: DAY_6_03, mode: 'code', model: 'm2', requestCount: 1, cost: 20_000 },
    ]) {
      await insertUsageHourly({
        userNumericId: user.user_numeric_id as number,
        requestedModel: 'kilo-auto/efficient',
        autoModel: 'kilo-auto/efficient',
        ...row,
      });
    }

    const result = await breakdown({ splitBy: 'servedModel' });
    const usage = await createCaller({ user }).getBreakdown({
      ...WINDOW,
      granularity: 'day',
      dimension: 'model',
      metric: 'cost',
    });

    expect(result.groups).toEqual([
      {
        label: 'm1',
        billedCostMicrodollars: 90_000,
        notEstimatedCostMicrodollars: 30_000,
        cells: [
          cell('2026-12-05', 'efficient', [2, 60_000, 100_000, 40_000]),
          cell('2026-12-05', 'frontier', [1, 30_000, null, null]),
        ],
      },
      {
        label: 'm2',
        billedCostMicrodollars: 90_000,
        notEstimatedCostMicrodollars: 0,
        cells: [
          cell('2026-12-05', 'efficient', [1, 70_000, 50_000, -20_000]),
          cell('2026-12-06', 'efficient', [1, 20_000, 50_000, 30_000]),
        ],
      },
    ]);
    expect(usage.breakdown.map(row => row.key).sort()).toEqual(['m1', 'm2']);
    expectReconciled(result);
  });

  test('an unavailable baseline leaves every savings figure null, with its reason', async () => {
    jest
      .mocked(getCachedSavingsBaselines)
      .mockResolvedValue({ status: 'unavailable', reason: 'benchmark' });

    const result = await breakdown({});

    expect(result.baselineUnavailableReason).toBe('benchmark');
    expect(result.groups.flatMap(group => group.cells.map(c => c.savingsMicrodollars))).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expectReconciled(result);
  });

  test('served models are open to billing readers; only an admitted admin sees the baseline model', async () => {
    const admin = await insertTestUser({ is_admin: true });
    await autoAnswers({ userNumericId: admin.user_numeric_id as number, model: 'm1' });
    const asAdmin = () =>
      createCaller({ user: admin }).getSavingsBreakdown({ ...WINDOW, splitBy: 'servedModel' });
    const token = createCaller({
      user: admin,
      authViaToken: true,
      userBearerFamily: 'uts' as const,
      credential: 'human_bearer' as const,
    });

    const asUser = await breakdown({ splitBy: 'servedModel' });
    const refused = await asAdmin();
    jest.mocked(requireStaffAuthority).mockImplementation(async ctx => ({
      user: ctx.user,
      stepUp: { status: 'absent' },
      decision: null,
    }));
    const admitted = await asAdmin();
    jest
      .mocked(requireStaffAuthority)
      .mockImplementation(
        jest.requireActual<{ requireStaffAuthority: typeof requireStaffAuthority }>(
          '@kilocode/web-shared/lib/trpc/init'
        ).requireStaffAuthority
      );
    const viaToken = await token.getSavingsBreakdown({ ...WINDOW, splitBy: 'servedModel' });

    expect(asUser.groups.map(group => group.label)).toEqual(['m1', 'm2']);
    expect(asUser.baselines).toEqual([
      {
        router: 'efficient',
        benchmarkVersion: 'v1',
        minAccuracy: 0.7,
        subtasks: [{ subtask: FEATURE, accuracy: 0.8, costPerAnswerMicrodollars: 50_000 }],
      },
    ]);
    for (const result of [asUser, refused, viaToken]) {
      expect(JSON.stringify(result)).not.toContain('"model"');
    }
    expect(admitted.groups.map(group => group.label)).toEqual(['m1']);
    expect(admitted.baselines.map(baseline => baseline.model)).toEqual(['m']);
    expect(admitted).toEqual({
      ...refused,
      baselines: refused.baselines.map(baseline => ({ ...baseline, model: 'm' })),
    });
  });

  test('groups past the limit form one remainder with a null label', async () => {
    const result = await breakdown({ limit: 1 });

    expect(result.groups.map(group => group.label)).toEqual(['code', null]);
    expect(result.groups[1]).toEqual({
      label: null,
      billedCostMicrodollars: 100_000,
      notEstimatedCostMicrodollars: 30_000,
      cells: [
        cell('2026-12-05', 'efficient', [1, 70_000, 50_000, -20_000]),
        cell('2026-12-05', 'frontier', [1, 30_000, null, null]),
      ],
    });
    expectReconciled(result);
  });

  test('a window of live hours only has no groups but reports the savings start', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-07T05:30:00.000Z'));
    const today = { startDate: '2026-12-07T00:00:00.000Z', endDate: '2026-12-08T00:00:00.000Z' };

    await expect(breakdown(today)).resolves.toEqual({
      dataAvailableSince: '2026-12-04T00:00:00.000Z',
      days: [],
      totals: { cells: [], notEstimatedCostMicrodollars: 0 },
      groups: [],
      baselines: [],
      baselineUnavailableReason: null,
    });
  });

  test('each router baseline lists only the subtasks of its own cells', async () => {
    const pairs = Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [
        route,
        { model: 'm', variant: null, accuracy: 0.8, avgCostUsd: 0.05 },
      ])
    ) as SavingsBaseline['subtasks'];
    jest.mocked(getCachedSavingsBaselines).mockResolvedValue({
      status: 'ok',
      baselines: {
        efficient: { ...efficient, subtasks: pairs },
        frontier: { ...efficient, router: 'frontier', subtasks: pairs },
      },
    });
    // Efficient already has feature development, and Frontier has it too.
    await autoAnswers({ subtaskType: SUBTASK_TYPE_CODES.code_generation, mode: 'code' });
    await autoAnswers({
      autoModel: 'kilo-auto/frontier',
      subtaskType: SUBTASK_TYPE_CODES.bug_fixing,
      mode: 'code',
    });

    const result = await breakdown({});

    expect(
      result.baselines.map(baseline => [
        baseline.router,
        baseline.subtasks.map(pair => pair.subtask).sort(),
      ])
    ).toEqual([
      ['efficient', ['implementation/code_generation', FEATURE]],
      ['frontier', ['debugging/bug_fixing', FEATURE]],
    ]);
  });

  test('rejects an unknown split and a limit over 100', async () => {
    await expect(breakdown({ splitBy: 'feature' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(breakdown({ limit: 101 })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('accepts a window of 93 days and rejects one of 94', async () => {
    const start = (days: number) =>
      new Date(Date.parse(WINDOW.endDate) - days * 86_400_000).toISOString();

    await expect(breakdown({ startDate: start(94) })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(breakdown({ startDate: start(93) })).resolves.toMatchObject({
      groups: expect.arrayContaining([expect.objectContaining({ label: 'code' })]),
    });
  });
});

describe('benchmark routing table callers in apps/web/src and packages/web-shared/src', () => {
  const ROOT = path.resolve(__dirname, '../../../..');
  const SOURCE_ROOTS = ['apps/web/src', 'packages/web-shared/src'];

  function sourceFiles(dir: string): string[] {
    return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(relative);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [relative] : [];
    });
  }
  const files = SOURCE_ROOTS.flatMap(sourceFiles);
  const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
  const callers = (symbol: string, definedIn: string) =>
    files
      .filter(file => file !== definedIn && new RegExp(`\\b${symbol}\\b`).test(read(file)))
      .sort();

  // The table names every benchmarked model. The savings branch is pinned hop by hop up to the
  // router, so a new caller there fails until it is reviewed for who can reach it. The routing
  // cache is pinned only as a direct caller; the consumers of getCachedRoutingTable are not.
  test('only the admin route, the routing cache and the savings baseline call the table, and each savings hop has one caller', () => {
    expect(
      callers(
        'getBenchmarkRoutingTable',
        'packages/web-shared/src/lib/ai-gateway/auto-routing-benchmark-admin-client.ts'
      )
    ).toEqual([
      'apps/web/src/app/admin/api/auto-routing/benchmark-routing-table/route.ts',
      'packages/web-shared/src/lib/ai-gateway/auto-routing-savings-benchmark.ts',
      'packages/web-shared/src/lib/ai-gateway/auto-routing-table-cache.ts',
    ]);
    expect(
      callers(
        'getSavingsBenchmark',
        'packages/web-shared/src/lib/ai-gateway/auto-routing-savings-benchmark.ts'
      )
    ).toEqual(['apps/web/src/lib/usage-analytics/savings-baseline.ts']);
    expect(
      callers('getSavingsBaseline', 'apps/web/src/lib/usage-analytics/savings-baseline.ts')
    ).toEqual(['apps/web/src/lib/auto-routing-analytics/savings-baseline-cache.ts']);
    expect(
      callers(
        'getCachedSavingsBaselines',
        'apps/web/src/lib/auto-routing-analytics/savings-baseline-cache.ts'
      )
    ).toEqual(['apps/web/src/routers/auto-routing-analytics-router.ts']);
  });

  test('the admin route stays admin-only and the router names the model only after admission', () => {
    expect(
      read('apps/web/src/app/admin/api/auto-routing/benchmark-routing-table/route.ts')
    ).toMatch(/getUserFromAuth\(\{ adminOnly: true \}\)/);
    const router = read('apps/web/src/routers/auto-routing-analytics-router.ts');
    expect(router.match(/\.model\b/g)).toEqual(['.model']);
    expect(router).toContain('...(showModel && { model: baseline.model })');
    expect(router).toMatch(/const showModel =\s+[^;]*await canSeeBaselineModel\(ctx\)\);/);
    expect(router).toContain('if (!ctx.user.is_admin) return false;');
  });

  test('a non-admin response names no benchmarked model, even with many candidates', async () => {
    await answers({ autoAnswerCost: 20_000 });
    const candidates = Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [
        route,
        { model: `secret/${route}`, variant: null, accuracy: 0.9, avgCostUsd: 0.05 },
      ])
    ) as SavingsBaseline['subtasks'];
    jest.mocked(getCachedSavingsBaselines).mockResolvedValue({
      status: 'ok',
      baselines: {
        efficient: { ...efficient, model: 'secret/efficient', subtasks: candidates },
        frontier: {
          ...efficient,
          router: 'frontier',
          model: 'secret/frontier',
          subtasks: candidates,
        },
      },
    });

    const body = JSON.stringify(await dailySavings());

    expect(body).not.toContain('secret/');
    expect(body).not.toContain('"model"');
  });
});

describe('DailySavingsInputSchema', () => {
  test('drops the cost source, granularity and benchmark projects, and caps the window at 93 days', () => {
    const parsed = DailySavingsInputSchema.parse({
      ...WINDOW,
      costSource: 'market_cost',
      granularity: 'hour',
      benchmarkProjects: true,
    });
    expect(parsed).not.toHaveProperty('costSource');
    expect(parsed).not.toHaveProperty('granularity');
    expect(parsed).not.toHaveProperty('benchmarkProjects');
    const end = (days: number) => new Date(Date.parse(WINDOW.startDate) + days * 86_400_000);
    const window = (days: number) => ({ ...WINDOW, endDate: end(days).toISOString() });
    expect(DailySavingsInputSchema.safeParse(window(93)).success).toBe(true);
    expect(DailySavingsInputSchema.safeParse(window(94)).success).toBe(false);
  });
});

describe('getSavings', () => {
  const PERIOD = { startDate: '2026-12-05T00:00:00.000Z', endDate: '2026-12-08T00:00:00.000Z' };
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let inOrg: number;

  const savings = (input: Record<string, unknown> = {}, as: TestUser = user) =>
    createCaller({ user: as }).getSavings({
      organizationId: org.id,
      router: 'efficient',
      ...PERIOD,
      ...input,
    });
  const orgAnswers = (overrides: Partial<RoutingUsageHourlyFixture>) =>
    answers({ organizationNumericId: inOrg, ...overrides });
  const classifier = (cost: number, overrides: Partial<RoutingUsageHourlyFixture> = {}) =>
    insertRoutingUsageHourly({
      hour: DAY_5_10,
      organizationNumericId: inOrg,
      userNumericId: user.user_numeric_id as number,
      model: ROUTING_CLASSIFIER_MODEL,
      autoModel: 'kilo-auto/efficient',
      taskType: TASK_TYPE_CODES.implementation,
      subtaskType: SUBTASK_TYPE_CODES.feature_development,
      cost,
      ...overrides,
    });
  /** A daily point: day, at, then cumulative actual, estimated and matched, built hours, partial. */
  const point = (day: string | null, at: string, figures: (number | null)[], partial = false) => ({
    day,
    at,
    actualAnswerCost: figures[0],
    estimatedAnswerCost: figures[1],
    matchedAnswerCount: figures[2],
    builtHourCount: figures[3],
    partial,
  });
  const admitStaff = () =>
    jest.mocked(requireStaffAuthority).mockImplementation(async (ctx): Promise<StaffAdmission> => ({
      user: ctx.user,
      stepUp: { status: 'absent' },
      decision: null,
    }));

  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-08T00:30:00.000Z'));
    await recordUsageHours(BUILT_UNTIL, PERIOD.endDate);
    await recordRoutingHours(PERIOD.startDate, PERIOD.endDate, 2);
    clearUsageCoverageCacheForTest();
    org = await createTestOrganization('Period savings', user.id, 0);
    inOrg = org.organization_numeric_id as number;
    await orgAnswers({ autoAnswerCount: 2, autoAnswerCost: 40_000 });
    await orgAnswers({ hour: '2026-12-07T10:00:00.000Z', autoAnswerCost: 20_000 });
  });

  test('sums the tier into a cumulative series that starts at zero and carries through a day without usage', async () => {
    // Another organization's answers stay out.
    await answers({ autoAnswerCount: 9, autoAnswerCost: 1 });

    const result = await savings();

    expect(result).toMatchObject({
      router: 'efficient',
      dataAvailableSince: '2026-12-04T00:00:00.000Z',
      usageWindow: PERIOD,
      answerSpendMicrodollars: 60_000,
      classifierChargesMicrodollars: 0,
      totalAutoSpendMicrodollars: 60_000,
      notEstimatedCostMicrodollars: 0,
      baselineUnavailableReason: null,
    });
    expect(result.baselines).toEqual([
      {
        kind: 'kilo-wide',
        benchmarkVersion: 'v1',
        minimumBenchmarkAccuracy: 0.7,
        totals: {
          actualAnswerCost: 60_000,
          estimatedAnswerCost: 150_000,
          estimatedSavings: 90_000,
        },
        coverage: {
          totalAnswerCount: 3,
          matchedAnswerCount: 3,
          builtHourCount: 72,
          expectedHourCount: 72,
        },
        daily: [
          point(null, PERIOD.startDate, [0, 0, 0, 0]),
          point('2026-12-05', '2026-12-06T00:00:00.000Z', [40_000, 100_000, 2, 24]),
          point('2026-12-06', '2026-12-07T00:00:00.000Z', [40_000, 100_000, 2, 24]),
          point('2026-12-07', PERIOD.endDate, [60_000, 150_000, 3, 24]),
        ],
      },
    ]);
  });

  test('a day without a built hour is a gap, and the window keeps its exact hours', async () => {
    await recordRoutingHours('2026-12-06T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 1);
    await orgAnswers({ hour: '2026-12-07T12:00:00.000Z', autoAnswerCost: 5_000 });

    const gap = await savings();
    const hours = await savings({ startDate: DAY_5_10, endDate: '2026-12-07T12:00:00.000Z' });

    expect(gap.baselines[0]?.daily.slice(2)).toEqual([
      point('2026-12-06', '2026-12-07T00:00:00.000Z', [40_000, 100_000, 2, 0], true),
      point('2026-12-07', PERIOD.endDate, [65_000, 200_000, 4, 24]),
    ]);
    expect(gap.baselines[0]?.coverage).toMatchObject({ builtHourCount: 48, expectedHourCount: 72 });
    expect(hours.usageWindow).toEqual({
      startDate: DAY_5_10,
      endDate: '2026-12-07T12:00:00.000Z',
    });
    expect(hours.answerSpendMicrodollars).toBe(60_000);
    expect(hours.baselines[0]?.daily.at(-1)).toEqual(
      point('2026-12-07', '2026-12-07T12:00:00.000Z', [60_000, 150_000, 3, 12])
    );
    // A leading day without a built hour is null and leaves the starting point at zero.
    const leading = await savings({ startDate: '2026-12-04T00:00:00.000Z' });
    expect(leading.baselines[0]?.daily.slice(0, 2)).toEqual([
      point(null, '2026-12-04T00:00:00.000Z', [0, 0, 0, 0]),
      point('2026-12-04', PERIOD.startDate, [null, null, null, 0], true),
    ]);
    // A window before data is available reads no hour.
    await expect(
      savings({ startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-03T00:00:00.000Z' })
    ).resolves.toMatchObject({ dataAvailableSince: '2026-12-04T00:00:00.000Z', usageWindow: null });
  });

  test('a window without a verified hour has no usage window and zero spend', async () => {
    await recordRoutingHours(PERIOD.startDate, PERIOD.endDate, 1);
    clearUsageCoverageCacheForTest();

    const result = await savings();

    expect(result).toMatchObject({
      dataAvailableSince: '2026-12-04T00:00:00.000Z',
      usageWindow: null,
      answerSpendMicrodollars: 0,
      classifierChargesMicrodollars: 0,
      totalAutoSpendMicrodollars: 0,
      notEstimatedCostMicrodollars: 0,
    });
    expect(result.baselines[0]?.coverage).toMatchObject({
      builtHourCount: 0,
      expectedHourCount: 72,
    });
    expect(result.baselines[0]?.totals).toEqual({
      actualAnswerCost: null,
      estimatedAnswerCost: null,
      estimatedSavings: null,
    });
  });

  test('a window ending after the built end dates its last point at the built end', async () => {
    // Data is built through Dec 5 12:00.
    await db.execute(sql`DELETE FROM usage_hourly_hours WHERE hour >= '2026-12-05T12:00:00Z'`);
    clearUsageCoverageCacheForTest();

    const result = await savings({ endDate: '2026-12-05T15:00:00.000Z' });

    expect(result.usageWindow).toEqual({
      startDate: PERIOD.startDate,
      endDate: '2026-12-05T12:00:00.000Z',
    });
    expect(result.baselines[0]?.daily).toEqual([
      point(null, PERIOD.startDate, [0, 0, 0, 0]),
      point('2026-12-05', '2026-12-05T12:00:00.000Z', [40_000, 100_000, 2, 12]),
    ]);
  });

  test('a tier without paid answers has zero totals with an estimated day and null totals without one', async () => {
    const withDay = await savings({ router: 'frontier' });
    const beforeData = await savings({
      router: 'frontier',
      startDate: '2026-12-01T00:00:00.000Z',
      endDate: '2026-12-03T00:00:00.000Z',
    });

    expect(withDay.answerSpendMicrodollars).toBe(0);
    expect(withDay.baselines[0]?.totals).toEqual({
      actualAnswerCost: 0,
      estimatedAnswerCost: 0,
      estimatedSavings: 0,
    });
    expect(beforeData).toMatchObject({ answerSpendMicrodollars: 0, usageWindow: null });
    expect(beforeData.baselines[0]?.totals).toEqual({
      actualAnswerCost: null,
      estimatedAnswerCost: null,
      estimatedSavings: null,
    });
  });

  test('an unavailable baseline leaves every comparison null and counts the spend once as not estimated', async () => {
    jest
      .mocked(getCachedSavingsBaselines)
      .mockResolvedValue({ status: 'unavailable', reason: 'benchmark' });
    await classifier(1_000);

    const result = await savings();

    expect(result).toMatchObject({
      answerSpendMicrodollars: 60_000,
      totalAutoSpendMicrodollars: 61_000,
      notEstimatedCostMicrodollars: 60_000,
      baselineUnavailableReason: 'benchmark',
    });
    const [baseline] = result.baselines;
    expect(baseline).toMatchObject({
      benchmarkVersion: null,
      minimumBenchmarkAccuracy: null,
      totals: {
        actualAnswerCost: null,
        estimatedAnswerCost: null,
        estimatedSavings: null,
      },
      coverage: { totalAnswerCount: 3, matchedAnswerCount: 0 },
    });
    expect(baseline).not.toHaveProperty('model');
    expect(baseline?.daily.map(p => [p.actualAnswerCost, p.matchedAnswerCount])).toEqual([
      [null, null],
      [null, null],
      [null, null],
      [null, null],
    ]);
  });

  test('a tier whose paid answers could not be estimated has null estimates, with or without a lookup', async () => {
    const frontierAnswer = { autoModel: 'kilo-auto/frontier', hour: '2026-12-06T10:00:00.000Z' };
    await orgAnswers({ ...frontierAnswer, subtaskType: null, autoAnswerCost: 40_000 });
    await classifier(30_000, { autoModel: 'kilo-auto/frontier' });
    const nullEstimates = (result: Awaited<ReturnType<typeof savings>>) => {
      expect(result.baselines[0]?.totals).toMatchObject({
        estimatedAnswerCost: null,
        estimatedSavings: null,
      });
      expect(result.baselines[0]?.daily.map(p => p.estimatedAnswerCost)).toEqual([
        null,
        null,
        null,
        null,
      ]);
    };

    jest
      .mocked(getCachedSavingsBaselines)
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'benchmark' });
    const failed = await savings({ router: 'frontier' });
    jest.mocked(getCachedSavingsBaselines).mockResolvedValue({
      status: 'ok',
      baselines: { efficient, frontier: { ...efficient, router: 'frontier' } },
    });
    await orgAnswers({ ...frontierAnswer, subtaskType: SUBTASK_TYPE_CODES.bug_fixing });
    const unmatched = await savings({ router: 'frontier' });

    expect(failed).toMatchObject({
      answerSpendMicrodollars: 40_000,
      notEstimatedCostMicrodollars: 40_000,
      classifierChargesMicrodollars: 30_000,
      totalAutoSpendMicrodollars: 70_000,
    });
    nullEstimates(failed);
    nullEstimates(unmatched);
    // The Efficient tier still has matched answers and keeps its totals.
    expect((await savings()).baselines[0]?.totals.estimatedSavings).toBe(90_000);
  });

  test('returns 19 cents of Auto spend and implies a 5 cent net loss after charges', async () => {
    const baseline = {
      ...efficient,
      subtasks: {
        ...subtasks,
        [FEATURE]: { model: 'm', variant: null, accuracy: 0.8, avgCostUsd: 0.035 },
      },
    };
    jest.mocked(getCachedSavingsBaselines).mockResolvedValueOnce({
      status: 'ok',
      baselines: { efficient: baseline, frontier: null },
    });
    await orgAnswers({ hour: '2026-12-06T10:00:00.000Z', autoAnswerCost: 110_000 });
    await classifier(20_000);

    const result = await savings();
    expect(result).toMatchObject({
      answerSpendMicrodollars: 170_000,
      classifierChargesMicrodollars: 20_000,
      totalAutoSpendMicrodollars: 190_000,
    });
    const totals = result.baselines[0]?.totals;
    expect(totals).toEqual({
      actualAnswerCost: 170_000,
      estimatedAnswerCost: 140_000,
      estimatedSavings: -30_000,
    });
    if (totals?.estimatedSavings == null) throw new Error('Expected a savings estimate');
    expect(totals.estimatedSavings - result.classifierChargesMicrodollars).toBe(-50_000);
  });

  test('attributes classifier charges by tier alias and reports charges and answers without one once', async () => {
    await classifier(2_500);
    await classifier(500, { taskType: null, subtaskType: null });
    await classifier(700, { autoModel: undefined });
    await classifier(900, { autoModel: 'kilo-auto/frontier' });
    await orgAnswers({ autoModel: undefined, autoAnswerCost: 8_000 });

    const efficientTier = await savings();
    const frontierTier = await savings({ router: 'frontier' });

    expect(efficientTier).toMatchObject({
      answerSpendMicrodollars: 60_000,
      classifierChargesMicrodollars: 3_000,
      unlabelledClassifierChargesMicrodollars: 500,
      totalAutoSpendMicrodollars: 63_000,
      notEstimatedCostMicrodollars: 0,
      unattributedAnswerCostMicrodollars: 8_000,
      unattributedClassifierChargesMicrodollars: 700,
    });
    expect(efficientTier.baselines[0]?.totals).toMatchObject({ estimatedSavings: 90_000 });
    expect(frontierTier).toMatchObject({
      router: 'frontier',
      answerSpendMicrodollars: 0,
      classifierChargesMicrodollars: 900,
      unlabelledClassifierChargesMicrodollars: 0,
      totalAutoSpendMicrodollars: 900,
      unattributedAnswerCostMicrodollars: 8_000,
      unattributedClassifierChargesMicrodollars: 700,
    });
  });

  test('reports the tier spend without a match as not estimated and answers without an alias as unattributed', async () => {
    await orgAnswers({ subtaskType: SUBTASK_TYPE_CODES.bug_fixing, autoAnswerCost: 900 });
    await orgAnswers({ autoModel: undefined, autoAnswerCost: 400 });
    await orgAnswers({ autoModel: 'kilo-auto/frontier', autoAnswerCost: 300 });
    jest.mocked(getCachedSavingsBaselines).mockResolvedValue({
      status: 'ok',
      baselines: { efficient, frontier: { ...efficient, router: 'frontier' } },
    });

    const result = await savings();
    const frontierTier = await savings({ router: 'frontier' });

    expect(result).toMatchObject({
      answerSpendMicrodollars: 60_900,
      notEstimatedCostMicrodollars: 900,
      unattributedAnswerCostMicrodollars: 400,
    });
    expect(result.baselines[0]?.totals.actualAnswerCost).toBe(60_000);
    expect(result.baselines[0]?.coverage).toMatchObject({
      totalAnswerCount: 4,
      matchedAnswerCount: 3,
    });
    expect(frontierTier).toMatchObject({
      answerSpendMicrodollars: 300,
      notEstimatedCostMicrodollars: 0,
      unattributedAnswerCostMicrodollars: 400,
    });
    expect(frontierTier.baselines[0]?.coverage).toMatchObject({ matchedAnswerCount: 1 });
  });

  test('billing roles read it, only an admitted admin sees the baseline model, and others are refused', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const billing = await insertTestUser();
    const member = await insertTestUser();
    await db.insert(organization_memberships).values([
      { organization_id: org.id, kilo_user_id: admin.id, role: 'owner' },
      { organization_id: org.id, kilo_user_id: billing.id, role: 'billing_manager' },
      { organization_id: org.id, kilo_user_id: member.id, role: 'member' },
    ]);

    const asBilling = await savings({}, billing);
    admitStaff();
    const asAdmin = await savings({}, admin);

    expect(asBilling.baselines[0]).not.toHaveProperty('model');
    expect(JSON.stringify(asBilling)).not.toContain('"model"');
    expect(asAdmin.baselines[0]?.model).toBe('m');
    // Frontier has no baseline, so even an admitted admin gets no model for it.
    expect((await savings({ router: 'frontier' }, admin)).baselines[0]).not.toHaveProperty('model');
    const { model: _model, ...adminBaseline } = asAdmin.baselines[0] ?? {};
    expect(asBilling.baselines).toEqual([adminBaseline]);
    for (const refused of [member, other]) {
      await expect(savings({}, refused)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
  });

  test('an admin without step-up is refused the baseline model, like a billing manager', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const billing = await insertTestUser();
    await db.insert(organization_memberships).values([
      { organization_id: org.id, kilo_user_id: admin.id, role: 'owner' },
      { organization_id: org.id, kilo_user_id: billing.id, role: 'billing_manager' },
    ]);

    // The staff admission refuses the admin, as it does without step-up.
    const asAdmin = await savings({}, admin);
    const asBilling = await savings({}, billing);

    expect(requireStaffAuthority).toHaveBeenCalledWith(expect.objectContaining({ user: admin }), {
      actionClass: 'platform_read',
      target: { kind: 'none', id: null },
    });
    expect(asAdmin.baselines[0]).not.toHaveProperty('model');
    expect(JSON.stringify(asAdmin)).not.toContain('"model"');
    expect(asAdmin).toEqual(asBilling);
  });

  test('a sales demo organization reads as empty', async () => {
    await db.execute(
      sql`UPDATE organizations SET settings = jsonb_build_object('is_sales_demo', true) WHERE id = ${org.id}`
    );
    await classifier(1_000);

    await expect(savings()).resolves.toMatchObject({
      usageWindow: null,
      answerSpendMicrodollars: 0,
      classifierChargesMicrodollars: 0,
      baselines: [],
    });
  });

  test('a failed primary sales demo lookup returns the generic error and preserves access denial', async () => {
    const parameter = 'synthetic-query-parameter';
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.mocked(isSalesDemoScope).mockRejectedValueOnce(new Error(`Failed query: ${parameter}`));

    const failure = await savings().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TRPCError);
    expect(failure).toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Usage data temporarily unavailable',
    });
    expect(String((failure as TRPCError).message)).not.toContain(parameter);
    expect(JSON.stringify(error.mock.calls)).not.toContain(parameter);
    await expect(savings()).resolves.toMatchObject({ router: 'efficient' });

    jest.mocked(isSalesDemoScope).mockRejectedValueOnce(new Error(`Failed query: ${parameter}`));
    await expect(savings({}, other)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('a failed sales demo lookup for a window without readable hours returns the generic error', async () => {
    const billing = await insertTestUser();
    await db
      .insert(organization_memberships)
      .values({ organization_id: org.id, kilo_user_id: billing.id, role: 'billing_manager' });
    const parameter = '3f2a9c1e-7b4d-4e8a-9f6b-2c1d0e9a8b7c';
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // A window after the built end has no readable hour, so the plan is null.
    const future = { startDate: '2026-12-10T00:00:00.000Z', endDate: '2026-12-11T00:00:00.000Z' };
    const token = createCaller({
      user: billing,
      authViaToken: true,
      userBearerFamily: 'uts' as const,
      credential: 'human_bearer' as const,
    });

    for (const call of [
      () => savings(future, billing),
      () =>
        token.getSavings({
          organizationId: org.id,
          router: 'efficient',
          ...future,
        }),
    ]) {
      jest
        .mocked(isSalesDemoScope)
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(
          new Error(`Failed query: select bool_and(...) from organizations params: ${parameter}`)
        );
      const failure = await call().catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(TRPCError);
      expect(failure).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Usage data temporarily unavailable',
      });
      expect(String((failure as TRPCError).message)).not.toMatch(/Failed query|3f2a9c1e/);
    }
    expect(isSalesDemoScope).toHaveBeenCalledWith([org.id]);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/Failed query|3f2a9c1e/);
    // Access is still checked first.
    jest.mocked(isSalesDemoScope).mockRejectedValueOnce(new Error('Failed query'));
    await expect(savings(future, other)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    // beforeEach restores the real implementation and clears any queued rejection.
  });

  test('reads and echoes the window as whole UTC hours of at most 40 characters', async () => {
    // 40 characters: a whole hour with a long zero fraction.
    const start = '2026-12-05T00:00:00.0000000000000000000Z';
    expect(start).toHaveLength(40);

    const result = await savings({ startDate: start, endDate: '2026-12-08T00:00:00Z' });

    expect(result.usageWindow).toEqual(PERIOD);
    expect(result.baselines[0]?.daily[0]?.at).toBe(PERIOD.startDate);
    expect(result.baselines[0]?.daily.at(-1)?.at).toBe(PERIOD.endDate);
    const periods = jest
      .mocked(console.log)
      .mock.calls.map(([line]): unknown => (typeof line === 'string' ? JSON.parse(line) : null))
      .flatMap(line =>
        typeof line === 'object' &&
        line !== null &&
        'route' in line &&
        line.route === 'autoRoutingAnalytics.getSavings' &&
        'period' in line
          ? [line.period]
          : []
      );
    expect(periods.length).toBeGreaterThan(0);
    expect(new Set(periods)).toEqual(new Set([`${PERIOD.startDate}/${PERIOD.endDate}`]));
    await expect(savings({ startDate: `${start.slice(0, -1)}0Z` })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('a full 30-day window that does not start at midnight serializes under 16 KiB', async () => {
    // Savings are read from 2026-12-04, so the window starts that day and data is built after it.
    const window = { startDate: '2026-12-04T05:00:00.000Z', endDate: '2027-01-03T05:00:00.000Z' };
    const builtUntil = '2027-01-04T00:00:00.000Z';
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-04T00:30:00.000Z'));
    await recordUsageHours(PERIOD.endDate, builtUntil);
    await recordRoutingHours(window.startDate, builtUntil, 2);
    clearUsageCoverageCacheForTest();
    for (let day = 0; day < 30; day++) {
      const hour = new Date(Date.parse(window.startDate) + day * 24 * 60 * 60 * 1000);
      await orgAnswers({ hour: hour.toISOString(), autoAnswerCost: 123_456_789 });
    }
    admitStaff();
    const admin = await insertTestUser({ is_admin: true });
    await db
      .insert(organization_memberships)
      .values({ organization_id: org.id, kilo_user_id: admin.id, role: 'owner' });

    const result = await savings(window, admin);

    expect(result.baselines[0]?.model).toBe('m');
    expect(result.baselines[0]?.daily).toHaveLength(32);
    expect(result.baselines[0]?.daily.every(point => point.actualAnswerCost !== null)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16_384);
  });

  test('a start before usage history is refused with a way to recover that getSavings accepts', async () => {
    await db.execute(
      sql`UPDATE organizations SET created_at = '2026-11-01T00:00:00Z' WHERE id = ${org.id}`
    );

    for (const window of [
      { startDate: '2026-11-25T00:00:00.000Z' },
      { startDate: '2026-11-25T00:00:00.000Z', endDate: '2026-11-28T00:00:00.000Z' },
    ]) {
      const failure = await savings(window).catch((e: unknown) => e);
      expect(failure).toMatchObject({ code: 'PRECONDITION_FAILED' });
      const { message } = failure as TRPCError;
      expect(message).not.toContain('allowPartialHistory');
      expect(message).toContain(
        'Choose a window that starts on or after 2026-12-01T00:00:00.000Z and ends after its start.'
      );
      // A retry that follows the advice passes input validation, even for a range wholly before coverage.
      const coverageStart = /starts on or after (\S+) and ends after its start/.exec(message)?.[1];
      expect(coverageStart).toBe('2026-12-01T00:00:00.000Z');
      const retryStart = Date.parse(coverageStart ?? '');
      const retry = {
        organizationId: org.id,
        router: 'efficient',
        startDate: new Date(retryStart).toISOString(),
        endDate: new Date(retryStart + 60 * 60 * 1000).toISOString(),
      };
      expect(SavingsInputSchema.safeParse(retry).success).toBe(true);
    }
  });
});

describe('SavingsInputSchema', () => {
  test('takes whole UTC hours, more than 0 and at most 30 days apart', () => {
    const input = (startDate: string, endDate: string) => ({
      organizationId: '1E7C5D3A-4B2F-4C1D-9E8F-7A6B5C4D3E2F',
      router: 'frontier',
      startDate,
      endDate,
    });
    const start = '2026-11-05T00:00:00.000Z';
    expect(SavingsInputSchema.parse(input(start, '2026-12-05T00:00:00.000Z')).organizationId).toBe(
      '1e7c5d3a-4b2f-4c1d-9e8f-7a6b5c4d3e2f'
    );
    for (const accepted of ['2026-11-05T00:00:00Z', '2026-11-05T00:00:00.0Z']) {
      expect(SavingsInputSchema.safeParse(input(accepted, '2026-11-06T00:00:00Z')).success).toBe(
        true
      );
    }
    for (const rejected of [
      input(start, '2026-12-05T01:00:00.000Z'),
      input(start, start),
      input('2026-11-05T00:30:00.000Z', '2026-11-06T00:00:00.000Z'),
      input('2026-11-05T00:00:00.0001Z', '2026-11-06T00:00:00.000Z'),
      input('2026-11-05T00:00:00.5Z', '2026-11-06T00:00:00.000Z'),
      input(start, '2026-11-06T00:00:00.0001Z'),
      { ...input(start, '2026-11-06T00:00:00.000Z'), router: 'balanced' },
    ]) {
      expect(SavingsInputSchema.safeParse(rejected).success).toBe(false);
    }
  });

  test('normalizes both whole-hour bounds at 39 and 40 characters and rejects 41', () => {
    const hour = (day: string, length: number) =>
      `2026-11-${day}T10:00:00.${'0'.repeat(length - 21)}Z`;
    for (const field of ['startDate', 'endDate'] as const) {
      for (const length of [39, 40, 41]) {
        const input = {
          organizationId: '1e7c5d3a-4b2f-4c1d-9e8f-7a6b5c4d3e2f',
          router: 'efficient',
          startDate: '2026-11-20T10:00:00Z',
          endDate: '2026-11-21T10:00:00Z',
          [field]: hour(field === 'startDate' ? '20' : '21', length),
        };
        expect(input[field]).toHaveLength(length);
        const parsed = SavingsInputSchema.safeParse(input);
        expect(parsed.success).toBe(length <= 40);
        if (parsed.success)
          expect(parsed.data[field]).toBe(
            `2026-11-${field === 'startDate' ? '20' : '21'}T10:00:00.000Z`
          );
      }
    }
  });

  test('reads at most 40 characters as YYYY-MM-DDTHH:00:00.000Z', () => {
    const input = (startDate: string) => ({
      organizationId: '1e7c5d3a-4b2f-4c1d-9e8f-7a6b5c4d3e2f',
      router: 'efficient',
      startDate,
      endDate: '2026-11-21T00:00:00Z',
    });
    const forty = '2026-11-20T10:00:00.0000000000000000000Z';

    expect(SavingsInputSchema.parse(input(forty))).toMatchObject({
      startDate: '2026-11-20T10:00:00.000Z',
      endDate: '2026-11-21T00:00:00.000Z',
    });
    expect(SavingsInputSchema.safeParse(input(`${forty.slice(0, -1)}0Z`)).success).toBe(false);
  });
});
