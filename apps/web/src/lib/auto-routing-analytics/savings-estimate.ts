import type { AutoRouter, TaxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import {
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';

/** Confirmed Auto answers of one UTC day, subtask and alias, from the savings measures. */
export type SavingsAnswerRow = {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  /** Null when the subtask is unknown. */
  subtask: TaxonomyRouteKey | null;
  /** The requested Auto alias, such as `kilo-auto/efficient`. */
  autoModel: string | null;
  answerCount: number;
  answerCostMicrodollars: number;
};

/** One UTC day of the window. `coveredHours` counts the hours whose savings measures are built. */
export type SavingsDayCoverage = { day: string; coveredHours: number; expectedHours: number };

export type SavingsDay = SavingsDayCoverage & { partial: boolean };

/** Money is integer microdollars. A null figure is unknown, never zero. */
export type SavingsCell = {
  day: string;
  subtask: TaxonomyRouteKey;
  router: AutoRouter;
  answerCount: number | null;
  billedCostMicrodollars: number | null;
  baselineCostMicrodollars: number | null;
  savingsMicrodollars: number | null;
  cumulativeSavingsMicrodollars: number | null;
};

export type SavingsEstimate = {
  days: SavingsDay[];
  cells: SavingsCell[];
  /** Billed cost of unestimated confirmed answers on covered days from `dataAvailableSince`. */
  notEstimatedCostMicrodollars: number;
};

// Balanced answers are estimated against the Efficient baseline.
const ROUTER_BY_AUTO_MODEL: ReadonlyMap<string, AutoRouter> = new Map<string, AutoRouter>([
  [KILO_AUTO_EFFICIENT_MODEL.id, 'efficient'],
  [KILO_AUTO_BALANCED_MODEL.id, 'efficient'],
  [KILO_AUTO_FRONTIER_MODEL.id, 'frontier'],
]);

/** The router whose baseline estimates an alias; null for Org Auto, custom pools and others. */
export function savingsRouter(autoModel: string | null): AutoRouter | null {
  return (autoModel !== null && ROUTER_BY_AUTO_MODEL.get(autoModel)) || null;
}

/** Baseline cost of one answer: the default pair's `avgCostUsd`, rounded to whole microdollars. */
export function baselineCostPerAnswerMicrodollars(
  baseline: SavingsBaseline | null,
  subtask: TaxonomyRouteKey
): number | null {
  const pair = baseline?.subtasks[subtask];
  return pair ? Math.round(pair.avgCostUsd * 1_000_000) : null;
}

type Totals = { count: number; cost: number };

/**
 * Daily savings per day, subtask and router: `baseline = answers ×
 * baselineCostPerAnswerMicrodollars` and `savings = baseline − billed`, negatives kept. Rows are
 * the subtask and router pairs with answers in `answers`, over every day of `coverage`.
 *
 * Precondition: `coverage` has at most one entry per day. The row source emits unique days;
 * duplicates are not merged here.
 *
 * - A day with no covered hour has null billed figures and null savings. A day with some
 *   uncovered hours is estimated over its covered hours and flagged `partial`.
 * - Days before `dataAvailableSince` have no estimate; with a null `dataAvailableSince` no day
 *   does. The first estimated day of a row is the later of the window start and that day.
 * - The cumulative figure sums a row's savings from its first estimated day and carries the last
 *   value over uncovered days.
 * - Answers with an unknown subtask, an alias without a baseline router or no baseline pair count
 *   only toward `notEstimatedCostMicrodollars`. Answers on days before `dataAvailableSince`, and
 *   all answers when it is null, keep their billed figures and are left out of it.
 */
export function estimateDailySavings(input: {
  answers: readonly SavingsAnswerRow[];
  coverage: readonly SavingsDayCoverage[];
  baselines: Readonly<Record<AutoRouter, SavingsBaseline | null>>;
  dataAvailableSince: string | null;
}): SavingsEstimate {
  const coverage = [...input.coverage].sort((a, b) => a.day.localeCompare(b.day));
  const coveredDays = new Set(coverage.filter(c => c.coveredHours > 0).map(c => c.day));
  const firstEstimatedDay = input.dataAvailableSince?.slice(0, 10) ?? null;
  const isEstimatedDay = (day: string) => firstEstimatedDay !== null && day >= firstEstimatedDay;

  const totals = new Map<string, Totals>();
  const rows = new Map<string, { subtask: TaxonomyRouteKey; router: AutoRouter }>();
  let notEstimatedCostMicrodollars = 0;
  for (const answer of input.answers) {
    if (!coveredDays.has(answer.day)) continue;
    const countsAsNotEstimated = isEstimatedDay(answer.day);
    const router = savingsRouter(answer.autoModel);
    const subtask = answer.subtask;
    if (router === null || subtask === null) {
      if (countsAsNotEstimated) notEstimatedCostMicrodollars += answer.answerCostMicrodollars;
      continue;
    }
    if (
      countsAsNotEstimated &&
      baselineCostPerAnswerMicrodollars(input.baselines[router], subtask) === null
    ) {
      notEstimatedCostMicrodollars += answer.answerCostMicrodollars;
    }
    const rowKey = `${subtask}|${router}`;
    rows.set(rowKey, { subtask, router });
    const key = `${answer.day}|${rowKey}`;
    const total = totals.get(key) ?? { count: 0, cost: 0 };
    total.count += answer.answerCount;
    total.cost += answer.answerCostMicrodollars;
    totals.set(key, total);
  }

  const cells: SavingsCell[] = [];
  const sortedRows = [...rows.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [rowKey, { subtask, router }] of sortedRows) {
    const perAnswer = baselineCostPerAnswerMicrodollars(input.baselines[router], subtask);
    let cumulative: number | null = null;
    for (const { day } of coverage) {
      const covered = coveredDays.has(day);
      const total = covered ? (totals.get(`${day}|${rowKey}`) ?? { count: 0, cost: 0 }) : null;
      const estimated = perAnswer !== null && isEstimatedDay(day);
      const baselineCost = estimated && total ? total.count * perAnswer : null;
      const savings = baselineCost !== null && total ? baselineCost - total.cost : null;
      if (savings !== null) cumulative = (cumulative ?? 0) + savings;
      cells.push({
        day,
        subtask,
        router,
        answerCount: total?.count ?? null,
        billedCostMicrodollars: total?.cost ?? null,
        baselineCostMicrodollars: baselineCost,
        savingsMicrodollars: savings,
        cumulativeSavingsMicrodollars: estimated ? cumulative : null,
      });
    }
  }

  return {
    days: coverage.map(c => ({ ...c, partial: c.coveredHours < c.expectedHours })),
    cells,
    notEstimatedCostMicrodollars,
  };
}
