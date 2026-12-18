import { describe, expect, test } from '@jest/globals';
import {
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type TaxonomyRouteKey,
} from '@kilocode/auto-routing-contracts';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import { estimateDailySavings, type SavingsAnswerRow } from './savings-estimate';
import { buildPeriodSavings } from './savings-period';

const FEATURE: TaxonomyRouteKey = 'implementation/feature_development';
const BUGS: TaxonomyRouteKey = 'debugging/bug_fixing';
const TESTS: TaxonomyRouteKey = 'implementation/test_creation';
const [DAY_1, DAY_2, DAY_3] = ['2026-12-06', '2026-12-07', '2026-12-08'];
const EFFICIENT = 'kilo-auto/efficient';

function baseline(router: 'efficient' | 'frontier', avgCostUsd: number): SavingsBaseline {
  return {
    model: 'anthropic/claude-sonnet-4.5',
    router,
    benchmarkVersion: 'v1',
    minAccuracy: 0.7,
    subtasks: Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => [
        route,
        route === FEATURE || route === TESTS
          ? { model: 'anthropic/claude-sonnet-4.5', variant: null, accuracy: 0.8, avgCostUsd }
          : null,
      ])
    ) as SavingsBaseline['subtasks'],
  };
}

const answer = (
  day: string,
  autoModel: string | null,
  n: number,
  cost: number,
  subtask: TaxonomyRouteKey | null = FEATURE
): SavingsAnswerRow => ({ day, subtask, autoModel, answerCount: n, answerCostMicrodollars: cost });

type PeriodOptions = {
  coveredHours?: number[];
  dataAvailableSince?: string | null;
  charges?: number;
  frontierCharges?: number;
  /** Routers whose baseline lookup failed: no baseline. */
  unavailable?: AutoRouter[];
};

function periodForAllRouters(answers: SavingsAnswerRow[], options: PeriodOptions = {}) {
  const coveredHours = options.coveredHours ?? [24, 24, 24];
  const dataAvailableSince =
    options.dataAvailableSince === undefined
      ? `${DAY_1}T00:00:00.000Z`
      : options.dataAvailableSince;
  const unavailable = (router: AutoRouter) => options.unavailable?.includes(router) ?? false;
  const estimate = estimateDailySavings({
    answers,
    coverage: [DAY_1, DAY_2, DAY_3].map((day, i) => ({
      day,
      coveredHours: coveredHours[i],
      expectedHours: 24,
    })),
    baselines: {
      efficient: unavailable('efficient') ? null : baseline('efficient', 0.07),
      frontier: unavailable('frontier') ? null : baseline('frontier', 0.5),
    },
    dataAvailableSince,
  });
  const result = buildPeriodSavings({
    estimate,
    answers,
    dataAvailableSince,
    attributableClassifierChargesMicrodollars: {
      efficient: options.charges ?? 0,
      frontier: options.frontierCharges ?? 0,
    },
  });
  return Object.assign(result, { estimate });
}

const period = (answers: SavingsAnswerRow[], options: PeriodOptions = {}) =>
  periodForAllRouters(answers, options).routers.efficient;

describe('buildPeriodSavings', () => {
  test("subtracts each router's attributable classifier charges from its net savings", () => {
    // 14 cents estimated, 17 cents billed and 2 cents of classifier charges: a 5-cent loss.
    // Frontier has no usage, so its net savings are minus its own 3 cents of charges.
    const { routers } = periodForAllRouters([answer(DAY_1, EFFICIENT, 2, 170_000)], {
      charges: 20_000,
      frontierCharges: 30_000,
    });

    expect(routers.efficient.summary).toMatchObject({
      actualAnswerCostMicrodollars: 170_000,
      estimatedAnswerCostMicrodollars: 140_000,
      estimatedSavingsMicrodollars: -30_000,
      netSavingsMicrodollars: -50_000,
    });
    expect(routers.frontier.summary.netSavingsMicrodollars).toBe(-30_000);
  });

  test('runs cumulative costs and reports zero changes on a built day without usage', () => {
    const { days } = period([
      answer(DAY_1, EFFICIENT, 1, 80_000),
      answer(DAY_3, EFFICIENT, 1, 60_000),
    ]);

    expect(
      days.map(d => [d.actualAnswerCostMicrodollars, d.estimatedAnswerCostMicrodollars])
    ).toEqual([
      [80_000, 70_000],
      [0, 0],
      [60_000, 70_000],
    ]);
    expect(days.map(d => d.cumulativeActualAnswerCostMicrodollars)).toEqual([
      80_000, 80_000, 140_000,
    ]);
    expect(days.map(d => d.cumulativeEstimatedAnswerCostMicrodollars)).toEqual([
      70_000, 70_000, 140_000,
    ]);
  });

  test('reports zeros, not nulls, for built days when the router has no usage', () => {
    const result = periodForAllRouters([]);
    const { days, summary } = result.routers.efficient;

    expect(days.map(d => d.actualAnswerCostMicrodollars)).toEqual([0, 0, 0]);
    expect(summary).toMatchObject({ estimatedSavingsMicrodollars: 0, netSavingsMicrodollars: 0 });
    expect(result).toMatchObject({ builtHourCount: 72, expectedHourCount: 72, partial: false });
  });

  test('carries the cumulative values over a gap day and flags partial coverage', () => {
    const result = periodForAllRouters(
      [answer(DAY_1, EFFICIENT, 1, 80_000), answer(DAY_3, EFFICIENT, 1, 60_000)],
      { coveredHours: [24, 0, 12] }
    );
    const { days } = result.routers.efficient;

    expect(days[1]).toEqual({
      day: DAY_2,
      builtHourCount: 0,
      expectedHourCount: 24,
      partial: true,
      actualAnswerCostMicrodollars: null,
      estimatedAnswerCostMicrodollars: null,
      cumulativeActualAnswerCostMicrodollars: 80_000,
      cumulativeEstimatedAnswerCostMicrodollars: 70_000,
    });
    expect(days[2]).toMatchObject({
      partial: true,
      cumulativeActualAnswerCostMicrodollars: 140_000,
    });
    expect(result).toMatchObject({ builtHourCount: 36, expectedHourCount: 72, partial: true });
  });

  test('leaves the cumulative values null over a leading gap until the first estimate', () => {
    const { days } = period([answer(DAY_2, EFFICIENT, 1, 80_000)], { coveredHours: [0, 24, 0] });

    expect(days[0]).toMatchObject({
      actualAnswerCostMicrodollars: null,
      cumulativeActualAnswerCostMicrodollars: null,
      cumulativeEstimatedAnswerCostMicrodollars: null,
    });
    expect(days.map(d => d.cumulativeActualAnswerCostMicrodollars)).toEqual([null, 80_000, 80_000]);
    expect(days.map(d => d.cumulativeEstimatedAnswerCostMicrodollars)).toEqual([
      null,
      70_000,
      70_000,
    ]);
  });

  test('leaves days before the savings start null and out of not-estimated', () => {
    const result = periodForAllRouters(
      [
        answer(DAY_1, EFFICIENT, 1, 80_000),
        answer(DAY_1, null, 1, 9_000),
        answer(DAY_2, EFFICIENT, 1, 60_000),
      ],
      { dataAvailableSince: `${DAY_2}T05:00:00.000Z` }
    );
    const { days, summary } = result.routers.efficient;

    expect(days[0]).toMatchObject({
      actualAnswerCostMicrodollars: null,
      cumulativeActualAnswerCostMicrodollars: null,
      cumulativeEstimatedAnswerCostMicrodollars: null,
    });
    expect(days[1].cumulativeActualAnswerCostMicrodollars).toBe(60_000);
    expect(summary.actualAnswerCostMicrodollars).toBe(60_000);
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('returns null costs and zero not-estimated when no savings start is known', () => {
    const result = periodForAllRouters([answer(DAY_1, null, 1, 9_000)], {
      dataAvailableSince: null,
    });
    const { days, summary } = result.routers.efficient;

    expect(days.every(d => d.cumulativeActualAnswerCostMicrodollars === null)).toBe(true);
    expect(summary).toMatchObject({
      actualAnswerCostMicrodollars: null,
      estimatedSavingsMicrodollars: null,
      netSavingsMicrodollars: null,
    });
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('returns null summary costs when every estimated day is a gap', () => {
    const { summary } = period([], { coveredHours: [0, 0, 0] });

    expect(summary.actualAnswerCostMicrodollars).toBeNull();
    expect(summary.netSavingsMicrodollars).toBeNull();
  });

  test('counts Balanced as Efficient and leaves other routers and unmatched answers out', () => {
    const result = periodForAllRouters([
      answer(DAY_1, 'kilo-auto/balanced', 1, 50_000),
      answer(DAY_1, 'kilo-auto/frontier', 1, 400_000),
      answer(DAY_1, EFFICIENT, 1, 30_000, BUGS),
      answer(DAY_1, 'custom/pool', 1, 7_000),
    ]);

    expect(result.routers.efficient.summary).toMatchObject({
      actualAnswerCostMicrodollars: 50_000,
      estimatedAnswerCostMicrodollars: 70_000,
    });
    expect(result.notEstimatedCostMicrodollars).toBe(37_000);
  });

  test('reports not-estimated cost once for the period, not per router', () => {
    const { estimate, ...result } = periodForAllRouters([
      answer(DAY_1, 'custom/pool', 1, 7_000),
      answer(DAY_2, EFFICIENT, 1, 30_000, BUGS),
      answer(DAY_2, 'kilo-auto/frontier', 1, 400_000),
    ]);

    expect(result.notEstimatedCostMicrodollars).toBe(37_000);
    expect(result.notEstimatedCostMicrodollars).toBe(estimate.notEstimatedCostMicrodollars);
    expect(result.routers.frontier.summary.actualAnswerCostMicrodollars).toBe(400_000);
    for (const router of [result.routers.efficient, result.routers.frontier]) {
      expect(router.summary).not.toHaveProperty('notEstimatedCostMicrodollars');
      expect(router.summary).not.toHaveProperty('partial');
    }
  });

  describe('when the baseline lookup fails', () => {
    const lookupFailed = { unavailable: ['efficient', 'frontier'] as AutoRouter[] };

    test('returns null actual and estimated costs, savings and net savings for the router', () => {
      const result = periodForAllRouters(
        [answer(DAY_1, EFFICIENT, 2, 170_000), answer(DAY_3, EFFICIENT, 1, 60_000)],
        lookupFailed
      );
      const { days, summary } = result.routers.efficient;

      expect(summary).toEqual({
        actualAnswerCostMicrodollars: null,
        estimatedAnswerCostMicrodollars: null,
        estimatedSavingsMicrodollars: null,
        netSavingsMicrodollars: null,
      });
      for (const d of days) {
        expect(d).toMatchObject({
          actualAnswerCostMicrodollars: null,
          estimatedAnswerCostMicrodollars: null,
          cumulativeActualAnswerCostMicrodollars: null,
          cumulativeEstimatedAnswerCostMicrodollars: null,
        });
      }
    });

    test("reports the router's billed spend once as not estimated", () => {
      const { estimate, ...result } = periodForAllRouters(
        [
          answer(DAY_1, EFFICIENT, 2, 170_000),
          answer(DAY_3, EFFICIENT, 1, 60_000),
          answer(DAY_2, 'kilo-auto/frontier', 1, 400_000),
        ],
        lookupFailed
      );

      expect(result.notEstimatedCostMicrodollars).toBe(630_000);
      expect(result.notEstimatedCostMicrodollars).toBe(estimate.notEstimatedCostMicrodollars);
      for (const router of [result.routers.efficient, result.routers.frontier]) {
        expect(router.summary.actualAnswerCostMicrodollars).toBeNull();
      }
    });

    test('returns null net savings, not a loss, when classifier charges apply', () => {
      const { summary } = period([answer(DAY_1, EFFICIENT, 1, 80_000)], {
        ...lookupFailed,
        charges: 20_000,
      });

      expect(summary).toEqual({
        actualAnswerCostMicrodollars: null,
        estimatedAnswerCostMicrodollars: null,
        estimatedSavingsMicrodollars: null,
        netSavingsMicrodollars: null,
      });
    });

    test('returns null for a router whose only paid answer is unlabelled, and never assigns unrouted spend to it', () => {
      const result = periodForAllRouters(
        [
          answer(DAY_1, EFFICIENT, 1, 80_000),
          answer(DAY_1, 'custom/pool', 1, 7_000),
          answer(DAY_2, 'kilo-auto/frontier', 1, 40_000, null),
        ],
        { ...lookupFailed, frontierCharges: 30_000 }
      );
      const { days, summary } = result.routers.frontier;

      expect(summary).toEqual({
        actualAnswerCostMicrodollars: null,
        estimatedAnswerCostMicrodollars: null,
        estimatedSavingsMicrodollars: null,
        netSavingsMicrodollars: null,
      });
      expect(days.map(d => d.estimatedAnswerCostMicrodollars)).toEqual([null, null, null]);
      expect(result.routers.efficient.summary.estimatedSavingsMicrodollars).toBeNull();
      expect(result.notEstimatedCostMicrodollars).toBe(127_000);
    });

    test('keeps zeros when the only cells are zero-cost placeholders', () => {
      // The answer before the start creates the row; its later cells are placeholders.
      const before = period([answer(DAY_1, EFFICIENT, 1, 80_000)], {
        ...lookupFailed,
        dataAvailableSince: `${DAY_2}T00:00:00.000Z`,
      });
      const free = period([answer(DAY_2, EFFICIENT, 1, 0)], lookupFailed);

      expect(before.days.map(d => d.estimatedAnswerCostMicrodollars)).toEqual([null, 0, 0]);
      expect(before.summary).toMatchObject({
        estimatedAnswerCostMicrodollars: 0,
        netSavingsMicrodollars: 0,
      });
      expect(free.summary).toMatchObject({
        estimatedAnswerCostMicrodollars: 0,
        netSavingsMicrodollars: 0,
      });
    });

    test('ignores paid usage on gap days and carries the zeros forward', () => {
      const gapOnly = period([answer(DAY_2, EFFICIENT, 1, 80_000)], {
        ...lookupFailed,
        coveredHours: [24, 0, 24],
      });
      const { days } = period(
        [answer(DAY_1, EFFICIENT, 1, 80_000), answer(DAY_3, EFFICIENT, 1, 60_000)],
        { ...lookupFailed, coveredHours: [24, 0, 24] }
      );

      expect(gapOnly.summary.netSavingsMicrodollars).toBe(0);
      expect(gapOnly.days.map(d => d.estimatedAnswerCostMicrodollars)).toEqual([0, null, 0]);
      expect(gapOnly.days.map(d => d.cumulativeActualAnswerCostMicrodollars)).toEqual([0, 0, 0]);
      expect(days.map(d => d.cumulativeActualAnswerCostMicrodollars)).toEqual([null, null, null]);
    });

    test('reports each router separately', () => {
      const answers = [
        answer(DAY_1, EFFICIENT, 1, 80_000),
        answer(DAY_1, EFFICIENT, 1, 30_000, BUGS),
        answer(DAY_1, 'kilo-auto/frontier', 1, 400_000),
      ];
      const efficientFailed = periodForAllRouters(answers, { unavailable: ['efficient'] });
      const frontierFailed = periodForAllRouters(answers, { unavailable: ['frontier'] });

      expect(efficientFailed.routers.efficient.summary.estimatedSavingsMicrodollars).toBeNull();
      expect(efficientFailed.routers.frontier.summary).toMatchObject({
        actualAnswerCostMicrodollars: 400_000,
        estimatedAnswerCostMicrodollars: 500_000,
        estimatedSavingsMicrodollars: 100_000,
      });
      expect(frontierFailed.routers.frontier.summary.actualAnswerCostMicrodollars).toBeNull();
      expect(frontierFailed.routers.efficient.summary).toMatchObject({
        actualAnswerCostMicrodollars: 80_000,
        estimatedAnswerCostMicrodollars: 70_000,
      });
    });
  });

  test('returns null when the lookup works but none of the paid answers match a pair', () => {
    const unmatched = period([
      answer(DAY_1, EFFICIENT, 1, 30_000, BUGS),
      answer(DAY_2, EFFICIENT, 1, 20_000, null),
    ]);

    expect(unmatched.summary).toEqual({
      actualAnswerCostMicrodollars: null,
      estimatedAnswerCostMicrodollars: null,
      estimatedSavingsMicrodollars: null,
      netSavingsMicrodollars: null,
    });
    expect(unmatched.days.map(d => d.cumulativeEstimatedAnswerCostMicrodollars)).toEqual([
      null,
      null,
      null,
    ]);
  });

  test('a matched answer before the savings start does not make later unmatched answers estimable', () => {
    // The answer before the start leaves zero-answer placeholder cells with a baseline cost.
    const { summary } = period(
      [answer(DAY_1, EFFICIENT, 1, 80_000), answer(DAY_2, EFFICIENT, 1, 30_000, BUGS)],
      { dataAvailableSince: `${DAY_2}T00:00:00.000Z` }
    );

    expect(summary.estimatedAnswerCostMicrodollars).toBeNull();
  });

  test('sums the matched cells of every subtask on a day', () => {
    const { days } = period([
      answer(DAY_1, EFFICIENT, 1, 80_000),
      answer(DAY_1, EFFICIENT, 1, 50_000, TESTS),
    ]);

    expect(days[0]).toMatchObject({
      actualAnswerCostMicrodollars: 130_000,
      estimatedAnswerCostMicrodollars: 140_000,
    });
  });

  test('keeps matched totals and counts unmatched spend once when some pairs are missing', () => {
    const { estimate, ...result } = periodForAllRouters([
      answer(DAY_1, EFFICIENT, 1, 80_000),
      answer(DAY_1, EFFICIENT, 1, 30_000, BUGS),
      answer(DAY_2, EFFICIENT, 2, 50_000, BUGS),
    ]);

    expect(estimate.cells.some(c => c.billedCostMicrodollars && !c.baselineCostMicrodollars)).toBe(
      true
    );
    expect(result.routers.efficient.summary).toEqual({
      actualAnswerCostMicrodollars: 80_000,
      estimatedAnswerCostMicrodollars: 70_000,
      estimatedSavingsMicrodollars: -10_000,
      netSavingsMicrodollars: -10_000,
    });
    expect(result.routers.efficient.days.map(d => d.estimatedAnswerCostMicrodollars)).toEqual([
      70_000, 0, 0,
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(80_000);
  });
});
