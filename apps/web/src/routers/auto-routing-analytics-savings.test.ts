import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { sql } from 'drizzle-orm';

import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { organization_memberships } from '@kilocode/db/schema';
import type { StaffAdmission } from '@kilocode/web-shared/lib/admin/admin-guard';
import { SUBTASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, requireStaffAuthority } from '@kilocode/web-shared/lib/trpc/init';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { TRPCError } from '@trpc/server';
import { getCachedSavingsBaselines } from '@/lib/auto-routing-analytics/savings-baseline-cache';
import { readSavingsCoverage, savingsRead } from '@/lib/auto-routing-analytics/savings-row-source';
import { clearUsageCoverageCacheForTest } from '@/lib/usage-analytics/coverage';
import { resolveNumericIds } from '@/lib/usage-analytics/query';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  insertRoutingUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { autoRoutingAnalyticsRouter } from './auto-routing-analytics-router';
import { DailySavingsInputSchema } from './auto-routing-analytics-schemas';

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
