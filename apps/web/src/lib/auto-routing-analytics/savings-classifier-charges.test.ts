import { beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { TAXONOMY_ROUTE_KEYS } from '@kilocode/auto-routing-contracts';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { resolveNumericIds, scopeConditions, scopeIdsToResolve } from '@/lib/usage-analytics/query';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  insertRoutingUsageHourly,
  recordUsageHours,
  type RoutingUsageHourlyFixture,
} from '@/tests/helpers/usage-hourly.helper';
import { UsageAnalyticsFiltersSchema } from '@/routers/usage-analytics-schemas';
import { estimatePeriodSavings } from './savings-period';
import { savingsRead, savingsRowSource } from './savings-row-source';

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;
type Database = Pick<typeof db, 'execute'>;

const WINDOW = { start: '2026-12-05T00:00:00.000Z', end: '2026-12-07T00:00:00.000Z' };
const DAY_5_10 = '2026-12-05T10:00:00.000Z';
const DAY_5_11 = '2026-12-05T11:00:00.000Z';
const DAY_6_10 = '2026-12-06T10:00:00.000Z';
const FEATURE = SUBTASK_TYPE_CODES.feature_development;
const IMPLEMENTATION = TASK_TYPE_CODES.implementation;
const EFFICIENT = 'kilo-auto/efficient';
const FRONTIER = 'kilo-auto/frontier';
const SERVED = 'served/model';

const subtasks = Object.fromEntries(
  TAXONOMY_ROUTE_KEYS.map(route => [
    route,
    route === 'implementation/feature_development'
      ? { model: 'm', variant: null, accuracy: 0.8, avgCostUsd: 0.05 }
      : null,
  ])
) as SavingsBaseline['subtasks'];
const baseline = (router: 'efficient' | 'frontier'): SavingsBaseline => ({
  model: 'm',
  router,
  benchmarkVersion: 'v1',
  minAccuracy: 0.7,
  subtasks,
});

let user: TestUser;

async function recordRoutingHours(from: string, to: string, version = 2) {
  await db.execute(sql`
    INSERT INTO auto_routing_usage_hourly_hours
      (hour, rows, general_usage_built_at, general_usage_matches, build_version)
    SELECT hour, 0, built_at, true, ${version}::integer
    FROM usage_hourly_hours
    WHERE hour >= ${from}::timestamptz AND hour < ${to}::timestamptz
    ON CONFLICT (hour) DO UPDATE SET build_version = excluded.build_version
  `);
}

function row(overrides: Partial<RoutingUsageHourlyFixture>) {
  return insertRoutingUsageHourly({
    hour: DAY_5_10,
    userNumericId: user.user_numeric_id as number,
    autoModel: EFFICIENT,
    taskType: IMPLEMENTATION,
    subtaskType: FEATURE,
    ...overrides,
  });
}

function answer(cost: number, overrides: Partial<RoutingUsageHourlyFixture> = {}) {
  return row({ model: SERVED, cost, autoAnswerCount: 1, autoAnswerCost: cost, ...overrides });
}

function classifier(cost: number, overrides: Partial<RoutingUsageHourlyFixture> = {}) {
  return row({ model: ROUTING_CLASSIFIER_MODEL, cost, ...overrides });
}

/** One combined savings read with classifier charges, scoped to `user` as `queryUsage` scopes it. */
async function read(database: Database = db) {
  const filters = UsageAnalyticsFiltersSchema.parse({
    startDate: WINDOW.start,
    endDate: WINDOW.end,
    granularity: 'day',
  });
  const ids = await resolveNumericIds(db, scopeIdsToResolve(filters, user.id));
  const scope = scopeConditions(filters, user.id, ids);
  if (!scope) throw new Error('empty scope');
  const savings = savingsRead(WINDOW, WINDOW.start, { classifierCharges: true });
  const source = savingsRowSource(WINDOW.start)(
    { rollup: [{ table: 'usage_hourly', ...WINDOW }], live: null },
    () => scope
  );
  const result = await database.execute<Record<string, unknown>>(savings.statement(source));
  const rows = savings.result(result.rows);
  if (!rows) throw new Error('statement did not run');
  return rows;
}

async function period(
  baselines: Record<'efficient' | 'frontier', SavingsBaseline | null> = {
    efficient: baseline('efficient'),
    frontier: null,
  }
) {
  return estimatePeriodSavings({ ...(await read()), baselines, dataAvailableSince: WINDOW.start });
}

beforeEach(async () => {
  await cleanupDbForTest();
  await recordUsageHours('2026-12-01T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
  await recordRoutingHours(WINDOW.start, WINDOW.end, 1);
  await recordRoutingHours(DAY_5_10, DAY_5_11);
  await recordRoutingHours(DAY_6_10, '2026-12-06T11:00:00.000Z');
  user = await insertTestUser();
});

describe('classifier charges in the savings read', () => {
  test('are attributed per tier from the alias, with the unlabelled subset', async () => {
    await classifier(5);
    await classifier(7, { autoModel: 'kilo-auto/balanced', hour: DAY_6_10, subtaskType: null });
    await classifier(11, { subtaskType: null });
    await classifier(13, { taskType: null });
    await classifier(17, { autoModel: FRONTIER });
    await classifier(19, { autoModel: FRONTIER, subtaskType: null });
    // Only the classifier itself is read, not another routing model whose id shares its prefix.
    await row({ model: 'auto-routing/grader', cost: 500 });
    await row({ model: 'auto-routing/grader', cost: 700, autoModel: FRONTIER, subtaskType: null });
    // A version-1 hour and other users are not read.
    await classifier(1000, { hour: DAY_5_11 });
    const other = await insertTestUser();
    await classifier(2000, { userNumericId: other.user_numeric_id as number });

    const { classifierCharges } = await period();
    expect(classifierCharges).toEqual({
      routers: {
        efficient: { chargesMicrodollars: 36, unlabelledChargesMicrodollars: 31 },
        frontier: { chargesMicrodollars: 36, unlabelledChargesMicrodollars: 19 },
      },
      unattributed: { chargesMicrodollars: 0, unlabelledChargesMicrodollars: 0 },
    });
  });

  test('rows without a savings alias are reported once as unattributed, never split', async () => {
    await classifier(3, { autoModel: null });
    await classifier(4, { autoModel: null, subtaskType: null });
    await classifier(6, { autoModel: 'kilo-auto/org' });
    await classifier(8);
    await answer(50_000, { autoModel: FRONTIER });

    const { classifierCharges, period: result } = await period({
      efficient: baseline('efficient'),
      frontier: baseline('frontier'),
    });
    expect(classifierCharges.unattributed).toEqual({
      chargesMicrodollars: 13,
      unlabelledChargesMicrodollars: 4,
    });
    expect(classifierCharges.routers.efficient.chargesMicrodollars).toBe(8);
    expect(classifierCharges.routers.frontier.chargesMicrodollars).toBe(0);
    expect(result.routers.efficient.summary.netSavingsMicrodollars).toBe(-8);
    expect(result.routers.frontier.summary.netSavingsMicrodollars).toBe(0);
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('answer spend plus classifier charges equals the Auto spend of each tier', async () => {
    await answer(40_000);
    await answer(60_000, { hour: DAY_6_10, subtaskType: null });
    await classifier(900);
    await classifier(100, { subtaskType: null });
    await answer(70_000, { autoModel: FRONTIER });
    await classifier(300, { autoModel: FRONTIER });
    // Usage that is neither a confirmed answer nor a classifier charge, such as a fallback.
    await row({ model: SERVED, cost: 5_000 });

    const rows = await read();
    const { classifierCharges } = estimatePeriodSavings({
      ...rows,
      baselines: { efficient: null, frontier: null },
      dataAvailableSince: WINDOW.start,
    });
    const answerSpend = (autoModel: string) =>
      rows.answers
        .filter(entry => entry.autoModel === autoModel)
        .reduce((sum, entry) => sum + entry.answerCostMicrodollars, 0);
    expect(answerSpend(EFFICIENT) + classifierCharges.routers.efficient.chargesMicrodollars).toBe(
      101_000
    );
    expect(answerSpend(FRONTIER) + classifierCharges.routers.frontier.chargesMicrodollars).toBe(
      70_300
    );
  });
});

describe('estimatePeriodSavings', () => {
  test('marks a router unavailable only when none of its paid answers could be estimated', async () => {
    await answer(40_000, { autoAnswerCount: 2 });
    // A paid Efficient answer without a pair: Efficient's own lookup works, so it stays estimated.
    await answer(9_000, { subtaskType: SUBTASK_TYPE_CODES.bug_fixing });
    await answer(70_000, { autoModel: FRONTIER });
    await classifier(1_000);
    await classifier(2_000, { autoModel: FRONTIER });

    const { period: result, classifierCharges } = await period({
      efficient: baseline('efficient'),
      frontier: null,
    });
    // Efficient keeps its matched figures, despite its unpaired answer, and nets its own charges.
    expect(result.routers.efficient.summary).toEqual({
      actualAnswerCostMicrodollars: 40_000,
      estimatedAnswerCostMicrodollars: 100_000,
      estimatedSavingsMicrodollars: 60_000,
      netSavingsMicrodollars: 59_000,
    });
    // Frontier's lookup failed: its figures are unavailable, its spend is counted once as not
    // estimated, and its charges are still reported.
    expect(result.routers.frontier.summary).toEqual({
      actualAnswerCostMicrodollars: null,
      estimatedAnswerCostMicrodollars: null,
      estimatedSavingsMicrodollars: null,
      netSavingsMicrodollars: null,
    });
    expect(result.routers.frontier.days.map(day => day.actualAnswerCostMicrodollars)).toEqual([
      null,
      null,
    ]);
    expect(result.routers.efficient.days.map(day => day.actualAnswerCostMicrodollars)).toEqual([
      40_000, 0,
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(79_000);
    expect(classifierCharges.routers.frontier.chargesMicrodollars).toBe(2_000);

    // With both baselines nothing is unavailable: the paid answer without a pair is not estimated
    // and the matched figures stay.
    const both = (
      await period({ efficient: baseline('efficient'), frontier: baseline('frontier') })
    ).period;
    expect(both.routers.efficient.summary.actualAnswerCostMicrodollars).toBe(40_000);
    expect(both.routers.frontier.summary.actualAnswerCostMicrodollars).toBe(70_000);
    expect(both.routers.frontier.summary.netSavingsMicrodollars).toBe(-22_000);
    expect(both.notEstimatedCostMicrodollars).toBe(9_000);
  });

  test('keeps unlabelled and unrouted spend in the unestimated total exactly once', async () => {
    await answer(80_000);
    await answer(40_000, { autoModel: FRONTIER, subtaskType: null });
    await answer(7_000, { autoModel: null });
    await classifier(30_000, { autoModel: FRONTIER });

    const { period: result, classifierCharges } = await period({
      efficient: null,
      frontier: baseline('frontier'),
    });

    const { summary, days } = result.routers.frontier;
    expect(summary).toEqual({
      actualAnswerCostMicrodollars: null,
      estimatedAnswerCostMicrodollars: null,
      estimatedSavingsMicrodollars: null,
      netSavingsMicrodollars: null,
    });
    expect(days.map(day => day.estimatedAnswerCostMicrodollars)).toEqual([null, null]);
    expect(classifierCharges.routers.frontier.chargesMicrodollars).toBe(30_000);
    expect(result.routers.efficient.summary.estimatedSavingsMicrodollars).toBeNull();
    expect(result.notEstimatedCostMicrodollars).toBe(127_000);
  });

  test('returns null when a working baseline matches none of the paid answers', async () => {
    await answer(30_000, { subtaskType: SUBTASK_TYPE_CODES.bug_fixing });
    await answer(20_000, { hour: DAY_6_10, subtaskType: null });

    const { period: result } = await period();
    const { summary, days } = result.routers.efficient;
    expect(summary).toEqual({
      actualAnswerCostMicrodollars: null,
      estimatedAnswerCostMicrodollars: null,
      estimatedSavingsMicrodollars: null,
      netSavingsMicrodollars: null,
    });
    expect(days.map(day => day.cumulativeEstimatedAnswerCostMicrodollars)).toEqual([null, null]);
    expect(result.notEstimatedCostMicrodollars).toBe(50_000);
  });

  test('a match before the savings start cannot make later unmatched answers estimable', async () => {
    await answer(80_000);
    await answer(30_000, { hour: DAY_6_10, subtaskType: SUBTASK_TYPE_CODES.bug_fixing });

    const { period: result } = estimatePeriodSavings({
      ...(await read()),
      baselines: { efficient: baseline('efficient'), frontier: null },
      dataAvailableSince: '2026-12-06T00:00:00.000Z',
    });

    // The earlier pair contributes only a zero-answer placeholder after the cutoff.
    expect(result.routers.efficient.summary.estimatedAnswerCostMicrodollars).toBeNull();
    expect(result.notEstimatedCostMicrodollars).toBe(30_000);
  });

  test('a router without paid answers keeps zero answer costs on lookup failure', async () => {
    await classifier(500, { autoModel: FRONTIER });

    const { period: result } = await period({ efficient: baseline('efficient'), frontier: null });
    expect(result.routers.frontier.summary).toEqual({
      actualAnswerCostMicrodollars: 0,
      estimatedAnswerCostMicrodollars: 0,
      estimatedSavingsMicrodollars: 0,
      netSavingsMicrodollars: -500,
    });
  });
});

describe('one snapshot', () => {
  test('an hour entering verification after the snapshot is in no part of the read', async () => {
    await answer(10_000, { hour: '2026-12-05T08:00:00.000Z' });
    await classifier(300, { hour: '2026-12-05T08:00:00.000Z' });
    await answer(20_000);
    await classifier(100);

    const before = await db.transaction(
      async tx => {
        await tx.execute(sql`SELECT 1`);
        await recordRoutingHours('2026-12-05T08:00:00.000Z', '2026-12-05T09:00:00.000Z');
        return read(tx);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
    const after = await read();

    const summarize = (rows: Awaited<ReturnType<typeof read>>) => ({
      coveredHours: rows.coverage.find(day => day.day === '2026-12-05')?.coveredHours,
      answerSpend: rows.answers.reduce((sum, entry) => sum + entry.answerCostMicrodollars, 0),
      charges: rows.classifierCharges.reduce((sum, entry) => sum + entry.chargesMicrodollars, 0),
    });
    expect(summarize(before)).toEqual({ coveredHours: 1, answerSpend: 20_000, charges: 100 });
    expect(summarize(after)).toEqual({ coveredHours: 2, answerSpend: 30_000, charges: 400 });
  });

  test('a read without classifier charges reads none', async () => {
    await classifier(100);
    const savings = savingsRead(WINDOW, WINDOW.start);
    const source = savingsRowSource(WINDOW.start)(
      { rollup: [{ table: 'usage_hourly', ...WINDOW }], live: null },
      () => [sql`true`]
    );
    const result = await db.execute<Record<string, unknown>>(savings.statement(source));
    expect(savings.result(result.rows)?.classifierCharges).toEqual([]);
  });
});
