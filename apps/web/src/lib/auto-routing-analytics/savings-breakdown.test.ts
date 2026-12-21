import { describe, expect, test } from '@jest/globals';
import { TAXONOMY_ROUTE_KEYS, type TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  estimateSavingsBreakdown,
  type SavingsBreakdown,
  type SavingsBreakdownAnswerRow,
} from './savings-breakdown';
import { estimateDailySavings } from './savings-estimate';
import type * as SavingsEstimate from './savings-estimate';

jest.mock('./savings-estimate', () => {
  const actual = jest.requireActual<typeof SavingsEstimate>('./savings-estimate');
  return { ...actual, estimateDailySavings: jest.fn(actual.estimateDailySavings) };
});

const FEATURE: TaxonomyRouteKey = 'implementation/feature_development';
const BUGS: TaxonomyRouteKey = 'debugging/bug_fixing';
const DAY_1 = '2026-12-06';
const DAY_2 = '2026-12-07';
const UNCOVERED_DAY = '2026-12-08';
const EFFICIENT = 'kilo-auto/efficient';
const FRONTIER = 'kilo-auto/frontier';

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
  value: string | null,
  day: string,
  subtask: TaxonomyRouteKey | null,
  n: number,
  cost: number,
  autoModel = EFFICIENT
): SavingsBreakdownAnswerRow {
  return { value, day, subtask, autoModel, answerCount: n, answerCostMicrodollars: cost };
}

const input = {
  coverage: [
    ...[DAY_1, DAY_2].map(day => ({ day, coveredHours: 24, expectedHours: 24 })),
    { day: UNCOVERED_DAY, coveredHours: 0, expectedHours: 24 },
  ],
  // BUGS has no Efficient pair; a fractional Frontier cost would drift under per-row rounding.
  baselines: {
    efficient: baseline({ [FEATURE]: 0.04 }),
    frontier: baseline({ [BUGS]: 0.0123456 }),
  },
  dataAvailableSince: `${DAY_1}T00:00:00.000Z`,
};

const FIELDS = [
  'answerCount',
  'billedCostMicrodollars',
  'baselineCostMicrodollars',
  'savingsMicrodollars',
  'cumulativeSavingsMicrodollars',
] as const;

function expectGroupsReconcile({ totals, groups }: SavingsBreakdown) {
  for (const total of totals.cells) {
    const parts = groups.flatMap(group =>
      group.cells.filter(
        c => c.day === total.day && c.subtask === total.subtask && c.router === total.router
      )
    );
    for (const field of FIELDS) {
      const values = parts.map(part => part[field]);
      const sum = values.every(v => v === null)
        ? null
        : values.reduce((s, v) => (s ?? 0) + (v ?? 0), 0);
      expect({ ...total, field, value: sum }).toEqual({ ...total, field, value: total[field] });
    }
  }
  const notEstimated = groups.reduce((sum, g) => sum + g.notEstimatedCostMicrodollars, 0);
  expect(notEstimated).toBe(totals.notEstimatedCostMicrodollars);
}

describe('estimateSavingsBreakdown', () => {
  const answers = [
    // Three cents saved by code and one cent lost by ask add up to the subtask's two cents saved.
    answer('code', DAY_1, FEATURE, 1, 25_000),
    answer('ask', DAY_1, FEATURE, 1, 50_000),
    answer('code', DAY_1, FEATURE, 1, 25_000),
    answer(null, DAY_2, FEATURE, 2, 50_000),
    answer('code', DAY_2, BUGS, 1, 20_000),
    answer('ask', DAY_2, BUGS, 333, 3_000_000, FRONTIER),
    answer('code', DAY_2, BUGS, 777, 9_000_000, FRONTIER),
    answer('ask', DAY_2, null, 1, 5_000),
    // Answers on a day whose savings measures are not built count nowhere.
    answer('ask', UNCOVERED_DAY, FEATURE, 1, 7_000),
    answer('ask', UNCOVERED_DAY, null, 1, 7_000),
  ];

  test('every group adds up to the subtask totals of the same answers', () => {
    const result = estimateSavingsBreakdown({ ...input, answers });

    expectGroupsReconcile(result);
    const uncovered = result.totals.cells.find(
      c => c.day === UNCOVERED_DAY && c.subtask === FEATURE
    );
    expect(uncovered).toMatchObject({
      billedCostMicrodollars: null,
      cumulativeSavingsMicrodollars: 50_000,
    });
    const day1 = result.totals.cells.find(c => c.day === DAY_1 && c.subtask === FEATURE);
    expect(day1?.savingsMicrodollars).toBe(20_000);
    const savings = (label: string) =>
      result.groups
        .find(g => g.label === label)
        ?.cells.find(c => c.day === DAY_1 && c.subtask === FEATURE)?.savingsMicrodollars;
    expect([savings('code'), savings('ask')]).toEqual([30_000, -10_000]);
  });

  test.each([1, 100])('sparse groups match the dense projection at limit %i', limit => {
    const request = {
      ...input,
      limit,
      answers: [
        ...answers,
        answer('unknown', DAY_1, FEATURE, 1, 40_000),
        answer('b', DAY_2, FEATURE, 1, 0),
        answer('a', DAY_1, FEATURE, 1, 0),
      ],
    };
    const dense = estimateSavingsBreakdown(request);
    const sparse = estimateSavingsBreakdown({ ...request, answeredGroupCellsOnly: true });

    expect(dense.groups[0].cells.some(cell => cell.answerCount === 0)).toBe(true);
    expect(sparse).toEqual({
      totals: dense.totals,
      groups: dense.groups.map(group => ({
        ...group,
        cells: group.cells.filter(cell => cell.answerCount),
      })),
    });
    expect(sparse.groups.map(group => group.label)).toEqual(
      limit === 1 ? ['code', null] : ['code', 'ask', 'unknown', 'a', 'b']
    );
  });

  test('labels a missing value unknown', () => {
    const { groups } = estimateSavingsBreakdown({ ...input, answers });
    expect(groups.find(g => g.label === 'unknown')?.billedCostMicrodollars).toBe(50_000);
  });

  test('keeps billed cost with null savings where no baseline pair exists', () => {
    const { groups } = estimateSavingsBreakdown({ ...input, answers });
    const code = groups.find(g => g.label === 'code');
    const bugs = code?.cells.find(
      c => c.day === DAY_2 && c.subtask === BUGS && c.router === 'efficient'
    );
    expect(bugs).toMatchObject({ billedCostMicrodollars: 20_000, savingsMicrodollars: null });
    expect(code?.notEstimatedCostMicrodollars).toBe(20_000);
  });

  test('counts billed cost that could not be estimated once in the ranking key', () => {
    const { groups } = estimateSavingsBreakdown({ ...input, answers });
    // `code` has no cell-less spend; its no-pair BUGS cost sits in a cell and is not added twice.
    // `ask` adds its unknown-subtask answer, which reaches no cell.
    expect(groups.map(g => [g.label, g.billedCostMicrodollars])).toEqual([
      ['code', 9_070_000],
      ['ask', 3_055_000],
      ['unknown', 50_000],
    ]);
  });

  test('ranks once over the period by all billed cost, ties by label', () => {
    const { groups } = estimateSavingsBreakdown({
      ...input,
      answers: [
        // `b` leads on day one and on answers; `a` leads on billed cost over the period.
        answer('b', DAY_1, FEATURE, 9, 60_000),
        answer('a', DAY_1, FEATURE, 1, 10_000),
        answer('a', DAY_2, FEATURE, 1, 70_000),
        answer('d', DAY_1, FEATURE, 1, 5_000),
        answer('c', DAY_1, FEATURE, 1, 5_000),
        // `e` is mostly spend that could not be estimated: an unknown subtask and an alias
        // without a baseline router.
        answer('e', DAY_1, FEATURE, 1, 1_000),
        answer('e', DAY_1, null, 1, 50_000),
        answer('e', DAY_2, FEATURE, 1, 49_000, 'kilo-auto/unrouted'),
      ],
    });
    expect(groups.map(g => [g.label, g.billedCostMicrodollars])).toEqual([
      ['e', 100_000],
      ['a', 80_000],
      ['b', 60_000],
      ['c', 5_000],
      ['d', 5_000],
    ]);
  });

  test('breaks ties by code-unit order of the label, not by locale', () => {
    const { groups } = estimateSavingsBreakdown({
      ...input,
      answers: [answer('a', DAY_1, FEATURE, 1, 5_000), answer('B', DAY_1, FEATURE, 1, 5_000)],
    });
    expect(groups.map(g => g.label)).toEqual(['B', 'a']);
  });

  test.each([
    ['before savings measures exist', null],
    ['on a day before dataAvailableSince', `${DAY_2}T00:00:00.000Z`],
  ])('ranks spend that could not be estimated %s', (_, dataAvailableSince) => {
    const { groups } = estimateSavingsBreakdown({
      ...input,
      dataAvailableSince,
      answers: [
        answer('q', DAY_1, FEATURE, 1, 20_000),
        answer('p', DAY_1, null, 1, 25_000),
        answer('p', DAY_1, FEATURE, 1, 5_000, 'kilo-auto/unrouted'),
      ],
    });
    expect(groups.map(g => [g.label, g.billedCostMicrodollars])).toEqual([
      ['p', 30_000],
      ['q', 20_000],
    ]);
    expect(groups.map(g => g.notEstimatedCostMicrodollars)).toEqual([0, 0]);
  });

  test('keeps only the remainder with a limit of 0', () => {
    const result = estimateSavingsBreakdown({ ...input, answers, limit: 0 });

    expect(result.groups.map(g => g.label)).toEqual([null]);
    expect(result.groups[0].billedCostMicrodollars).toBe(12_175_000);
    expectGroupsReconcile(result);
  });

  test('keeps the top groups and folds the rest into one remainder that preserves totals', () => {
    const result = estimateSavingsBreakdown({ ...input, answers, limit: 1 });

    expect(result.groups.map(g => g.label)).toEqual(['code', null]);
    expect(result.groups[1].notEstimatedCostMicrodollars).toBe(5_000);
    expectGroupsReconcile(result);
  });

  test('keeps 100 groups by default and adds a remainder only when groups are left over', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => answer(`m${i}`, DAY_1, FEATURE, 1, 1_000 + i));

    const exact = estimateSavingsBreakdown({ ...input, answers: many(100) });
    expect(exact.groups.map(g => g.label)).not.toContain(null);
    expect(exact.groups).toHaveLength(100);

    const over = estimateSavingsBreakdown({ ...input, answers: many(102) });
    expect(over.groups).toHaveLength(101);
    expect(over.groups[100]).toMatchObject({ label: null, billedCostMicrodollars: 2_001 });
    expectGroupsReconcile(over);
  });

  test('estimates only the kept groups, the remainder and the totals', () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      answer(`m${i}`, DAY_1, FEATURE, 1, 1_000 + i)
    );
    jest.mocked(estimateDailySavings).mockClear();

    const { groups } = estimateSavingsBreakdown({ ...input, answers: many, limit: 3 });

    expect(groups.map(g => g.label)).toEqual(['m49', 'm48', 'm47', null]);
    expect(estimateDailySavings).toHaveBeenCalledTimes(3 + 1 + 1);
  });

  test('forms no group from a value whose answers all fall on uncovered days', () => {
    const late = [answer('late', UNCOVERED_DAY, FEATURE, 1, 90_000)];
    const result = estimateSavingsBreakdown({ ...input, answers: [...answers, ...late] });
    const without = estimateSavingsBreakdown({ ...input, answers });

    expect(result.groups.map(g => g.label)).toEqual(['code', 'ask', 'unknown']);
    expect(result).toEqual(without);
  });

  test('gives no kept slot or remainder to a value seen only on uncovered days', () => {
    const { groups } = estimateSavingsBreakdown({
      ...input,
      limit: 1,
      // `a` would tie `b` at no billed cost and win on label.
      answers: [answer('a', UNCOVERED_DAY, FEATURE, 1, 90_000), answer('b', DAY_1, FEATURE, 1, 0)],
    });
    expect(groups.map(g => g.label)).toEqual(['b']);
  });
});
