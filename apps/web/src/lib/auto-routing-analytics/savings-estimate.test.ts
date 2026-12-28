import { describe, expect, test } from '@jest/globals';
import { TAXONOMY_ROUTE_KEYS, type TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import { ORG_AUTO_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  baselineCostPerAnswerMicrodollars,
  estimateDailySavings,
  savingsRouter,
  type SavingsAnswerRow,
  type SavingsDayCoverage,
} from './savings-estimate';

const FEATURE: TaxonomyRouteKey = 'implementation/feature_development';
const BUGS: TaxonomyRouteKey = 'debugging/bug_fixing';
const DAY_1 = '2026-12-06';
const DAY_2 = '2026-12-07';
const DAY_3 = '2026-12-08';

function baseline(avgCostUsd: Partial<Record<TaxonomyRouteKey, number>>): SavingsBaseline {
  return {
    model: 'anthropic/claude-sonnet-4.5',
    router: 'efficient',
    benchmarkVersion: 'v1',
    minAccuracy: 0.7,
    subtasks: Object.fromEntries(
      TAXONOMY_ROUTE_KEYS.map(route => {
        const cost = avgCostUsd[route];
        const pair = { model: 'anthropic/claude-sonnet-4.5', variant: null, accuracy: 0.8 };
        return [route, cost === undefined ? null : { ...pair, avgCostUsd: cost }];
      })
    ) as SavingsBaseline['subtasks'],
  };
}

function answer(
  day: string,
  subtask: TaxonomyRouteKey | null,
  autoModel: string | null,
  n: number,
  cost: number
): SavingsAnswerRow {
  return { day, subtask, autoModel, answerCount: n, answerCostMicrodollars: cost };
}

const fullDay = (day: string): SavingsDayCoverage => ({ day, coveredHours: 24, expectedHours: 24 });
const EFFICIENT = 'kilo-auto/efficient';
const baselines = { efficient: baseline({ [FEATURE]: 0.07 }), frontier: null };

describe('estimateDailySavings', () => {
  test('keeps negative savings and runs the cumulative total', () => {
    // Day one: $0.24 billed over 4 answers. One fallback answer ($0.04) is outside the measure,
    // 3 are confirmed, 2 match a baseline pair ($0.17 billed, $0.14 estimated).
    const result = estimateDailySavings({
      answers: [
        answer(DAY_1, FEATURE, EFFICIENT, 2, 170_000),
        answer(DAY_1, null, EFFICIENT, 1, 30_000),
        answer(DAY_2, FEATURE, EFFICIENT, 1, 50_000),
      ],
      coverage: [fullDay(DAY_1), fullDay(DAY_2)],
      baselines,
      dataAvailableSince: `${DAY_1}T00:00:00.000Z`,
    });

    const cell = { subtask: FEATURE, router: 'efficient', baselineCostMicrodollars: 140_000 };
    expect(result.cells[0]).toEqual({
      ...cell,
      day: DAY_1,
      answerCount: 2,
      billedCostMicrodollars: 170_000,
      savingsMicrodollars: -30_000,
      cumulativeSavingsMicrodollars: -30_000,
    });
    expect(result.cells[1]).toMatchObject({
      day: DAY_2,
      baselineCostMicrodollars: 70_000,
      savingsMicrodollars: 20_000,
      cumulativeSavingsMicrodollars: -10_000,
    });
    expect(result.notEstimatedCostMicrodollars).toBe(30_000);
    expect(result.days.map(day => day.partial)).toEqual([false, false]);
  });

  test('keeps billed amounts when the same answers are estimated against another benchmark cost', () => {
    const estimate = (avgCostUsd: number) =>
      estimateDailySavings({
        answers: [
          answer(DAY_1, FEATURE, EFFICIENT, 2, 170_000),
          answer(DAY_2, FEATURE, EFFICIENT, 1, 50_000),
        ],
        coverage: [fullDay(DAY_1), fullDay(DAY_2)],
        baselines: { efficient: baseline({ [FEATURE]: avgCostUsd }), frontier: null },
        dataAvailableSince: `${DAY_1}T00:00:00.000Z`,
      });
    const billed = (result: ReturnType<typeof estimate>) =>
      result.cells.map(cell => [cell.day, cell.answerCount, cell.billedCostMicrodollars]);

    const before = estimate(0.07);
    const after = estimate(0.1);

    expect(billed(after)).toEqual(billed(before));
    expect(billed(after)).toEqual([
      [DAY_1, 2, 170_000],
      [DAY_2, 1, 50_000],
    ]);
    expect(before.cells.map(cell => cell.savingsMicrodollars)).toEqual([-30_000, 20_000]);
    expect(after.cells.map(cell => cell.savingsMicrodollars)).toEqual([30_000, 50_000]);
  });

  test('flags partial days, leaves uncovered days null and carries the cumulative over them', () => {
    const result = estimateDailySavings({
      answers: [
        answer(DAY_1, FEATURE, EFFICIENT, 1, 50_000),
        answer(DAY_2, FEATURE, EFFICIENT, 9, 1),
        answer(DAY_3, FEATURE, EFFICIENT, 1, 60_000),
      ],
      coverage: [
        { day: DAY_3, coveredHours: 5, expectedHours: 13 },
        { day: DAY_2, coveredHours: 0, expectedHours: 24 },
        fullDay(DAY_1),
      ],
      baselines,
      dataAvailableSince: `${DAY_1}T00:00:00.000Z`,
    });

    expect(result.days).toEqual([
      { ...fullDay(DAY_1), partial: false },
      { day: DAY_2, coveredHours: 0, expectedHours: 24, partial: true },
      { day: DAY_3, coveredHours: 5, expectedHours: 13, partial: true },
    ]);
    expect(
      result.cells.map(cell => [
        cell.answerCount,
        cell.billedCostMicrodollars,
        cell.savingsMicrodollars,
        cell.cumulativeSavingsMicrodollars,
      ])
    ).toEqual([
      [1, 50_000, 20_000, 20_000],
      [null, null, null, 20_000],
      [1, 60_000, 10_000, 30_000],
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('starts on the data-available day, ignores earlier answers in not-estimated and reports zero', () => {
    const result = estimateDailySavings({
      answers: [
        answer(DAY_1, FEATURE, EFFICIENT, 1, 10_000),
        answer(DAY_1, null, EFFICIENT, 1, 20_000),
        answer(DAY_3, FEATURE, EFFICIENT, 1, 10_000),
      ],
      coverage: [fullDay(DAY_1), fullDay(DAY_2), fullDay(DAY_3)],
      baselines,
      dataAvailableSince: `${DAY_2}T05:00:00.000Z`,
    });

    expect(
      result.cells.map(cell => [
        cell.answerCount,
        cell.savingsMicrodollars,
        cell.cumulativeSavingsMicrodollars,
      ])
    ).toEqual([
      [1, null, null],
      [0, 0, 0],
      [1, 60_000, 60_000],
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('has a null cumulative when the first estimated day is a gap', () => {
    const result = estimateDailySavings({
      answers: [answer(DAY_2, FEATURE, EFFICIENT, 1, 50_000)],
      coverage: [{ day: DAY_1, coveredHours: 0, expectedHours: 24 }, fullDay(DAY_2)],
      baselines,
      dataAvailableSince: `${DAY_1}T00:00:00.000Z`,
    });

    expect(result.cells.map(cell => cell.cumulativeSavingsMicrodollars)).toEqual([null, 20_000]);
  });

  test('leaves answers unestimated and out of not-estimated when data is not available', () => {
    const result = estimateDailySavings({
      answers: [
        answer(DAY_1, FEATURE, EFFICIENT, 1, 10_000),
        answer(DAY_1, null, EFFICIENT, 1, 2_000),
      ],
      coverage: [fullDay(DAY_1)],
      baselines,
      dataAvailableSince: null,
    });

    expect(result.cells[0]).toMatchObject({
      billedCostMicrodollars: 10_000,
      savingsMicrodollars: null,
      cumulativeSavingsMicrodollars: null,
    });
    expect(result.notEstimatedCostMicrodollars).toBe(0);
  });

  test('counts Balanced as Efficient and leaves Org Auto, custom and unmatched answers unestimated', () => {
    const result = estimateDailySavings({
      answers: [
        answer(DAY_1, FEATURE, EFFICIENT, 1, 10_000),
        answer(DAY_1, FEATURE, 'kilo-auto/balanced', 2, 20_000),
        answer(DAY_1, FEATURE, ORG_AUTO_MODEL.id, 1, 1_000),
        answer(DAY_1, FEATURE, 'custom/pool', 1, 2_000),
        answer(DAY_1, BUGS, EFFICIENT, 1, 4_000),
        answer(DAY_1, FEATURE, 'kilo-auto/frontier', 1, 8_000),
        answer(DAY_1, FEATURE, null, 1, 16_000),
      ],
      coverage: [fullDay(DAY_1)],
      baselines,
      dataAvailableSince: DAY_1,
    });

    expect(
      result.cells.map(cell => [
        cell.subtask,
        cell.router,
        cell.answerCount,
        cell.billedCostMicrodollars,
        cell.baselineCostMicrodollars,
      ])
    ).toEqual([
      [BUGS, 'efficient', 1, 4_000, null],
      [FEATURE, 'efficient', 3, 30_000, 210_000],
      [FEATURE, 'frontier', 1, 8_000, null],
    ]);
    expect(result.notEstimatedCostMicrodollars).toBe(1_000 + 2_000 + 4_000 + 8_000 + 16_000);
  });
});

describe('savings helpers', () => {
  test('rounds the per-answer baseline to whole microdollars', () => {
    expect(baselineCostPerAnswerMicrodollars(baseline({ [FEATURE]: 0.0123456 }), FEATURE)).toBe(
      12_346
    );
    expect(baselineCostPerAnswerMicrodollars(baseline({ [FEATURE]: 0.0123456 }), BUGS)).toBeNull();
    expect(baselineCostPerAnswerMicrodollars(null, FEATURE)).toBeNull();
  });

  test('maps aliases to the router whose baseline applies', () => {
    expect(savingsRouter('kilo-auto/balanced')).toBe('efficient');
    expect(savingsRouter('kilo-auto/frontier')).toBe('frontier');
    expect(savingsRouter(null)).toBeNull();
  });

  test('maps no other alias, including Object.prototype member names', () => {
    for (const alias of [
      'kilo-auto/org',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
    ]) {
      expect(savingsRouter(alias)).toBeNull();
    }
  });
});
