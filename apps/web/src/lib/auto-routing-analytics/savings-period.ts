import type { AutoRouter } from '@kilocode/auto-routing-contracts';
import type { SavingsEstimate } from './savings-estimate';

/** One UTC day of the period. Money is integer microdollars; null means unknown, never zero. */
export type PeriodSavingsDay = {
  day: string;
  builtHourCount: number;
  expectedHourCount: number;
  partial: boolean;
  /** Billed cost of the day's estimated answers. */
  actualAnswerCostMicrodollars: number | null;
  /** Baseline cost of the same answers. */
  estimatedAnswerCostMicrodollars: number | null;
  cumulativeActualAnswerCostMicrodollars: number | null;
  cumulativeEstimatedAnswerCostMicrodollars: number | null;
};

export type PeriodSavingsSummary = {
  actualAnswerCostMicrodollars: number | null;
  estimatedAnswerCostMicrodollars: number | null;
  /** Estimated minus actual answer cost; negative is a loss. */
  estimatedSavingsMicrodollars: number | null;
  /** Estimated savings minus the attributable classifier charges. */
  netSavingsMicrodollars: number | null;
};

export type PeriodRouterSavings = { summary: PeriodSavingsSummary; days: PeriodSavingsDay[] };

/**
 * Coverage and not-estimated cost are router-agnostic, so they are reported once for the period,
 * outside the per-router summaries.
 */
export type PeriodSavings = {
  routers: Record<AutoRouter, PeriodRouterSavings>;
  /** Built hours summed over every day of the window. */
  builtHourCount: number;
  expectedHourCount: number;
  partial: boolean;
  /** Cost of answers without a baseline router or pair, from the estimate; never split by router. */
  notEstimatedCostMicrodollars: number;
};

/**
 * Period summary and cumulative daily series for each router, from `estimateDailySavings`.
 *
 * `dataAvailableSince` must be the value passed to `estimateDailySavings`.
 *
 * - A day is estimated when it is on or after `dataAvailableSince`. With a null
 *   `dataAvailableSince` no day is.
 * - An estimated day with built hours sums the router's cells that have a baseline cost; with no
 *   usage its changes are zero.
 * - An estimated day without built hours is a gap: its changes are null and the cumulative values
 *   carry forward. They stay null until the first estimated day with built hours.
 * - Days before the first estimated day have null changes and null cumulative values.
 * - Summary costs are null when no estimated day has built hours.
 * - A router's estimate is unavailable when `baselineUnavailable` is set for it and it has paid
 *   answers without a baseline cost on an estimated day with built hours. Its actual and
 *   estimated costs, estimated savings and net savings are then null on every day and in the
 *   summary; its billed cost stays only in `notEstimatedCostMicrodollars`. Without paid
 *   answers, or with a working lookup, missing pairs leave the matched totals unchanged.
 */
export function buildPeriodSavings(input: {
  estimate: SavingsEstimate;
  dataAvailableSince: string | null;
  attributableClassifierChargesMicrodollars: Record<AutoRouter, number>;
  /** True for a router whose baseline lookup failed or returned no baseline. */
  baselineUnavailable: Record<AutoRouter, boolean>;
}): PeriodSavings {
  const days = input.estimate.days;
  const builtHourCount = days.reduce((sum, day) => sum + day.coveredHours, 0);
  const expectedHourCount = days.reduce((sum, day) => sum + day.expectedHours, 0);
  const forRouter = (router: AutoRouter) =>
    buildRouterSavings({
      estimate: input.estimate,
      router,
      dataAvailableSince: input.dataAvailableSince,
      attributableClassifierChargesMicrodollars:
        input.attributableClassifierChargesMicrodollars[router],
      baselineUnavailable: input.baselineUnavailable[router],
    });
  return {
    routers: { efficient: forRouter('efficient'), frontier: forRouter('frontier') },
    builtHourCount,
    expectedHourCount,
    partial: builtHourCount < expectedHourCount,
    notEstimatedCostMicrodollars: input.estimate.notEstimatedCostMicrodollars,
  };
}

function buildRouterSavings(input: {
  estimate: SavingsEstimate;
  router: AutoRouter;
  dataAvailableSince: string | null;
  attributableClassifierChargesMicrodollars: number;
  baselineUnavailable: boolean;
}): PeriodRouterSavings {
  const firstEstimatedDay = input.dataAvailableSince?.slice(0, 10) ?? null;
  const builtEstimatedDays = new Set(
    input.estimate.days
      .filter(day => firstEstimatedDay !== null && day.day >= firstEstimatedDay)
      .filter(day => day.coveredHours > 0)
      .map(day => day.day)
  );
  const daily = new Map<string, { actual: number; estimated: number }>();
  let hasUnestimatedPaidAnswers = false;
  for (const cell of input.estimate.cells) {
    if (cell.router !== input.router) continue;
    if (cell.baselineCostMicrodollars === null) {
      if (builtEstimatedDays.has(cell.day) && (cell.billedCostMicrodollars ?? 0) > 0) {
        hasUnestimatedPaidAnswers = true;
      }
      continue;
    }
    const total = daily.get(cell.day) ?? { actual: 0, estimated: 0 };
    total.actual += cell.billedCostMicrodollars ?? 0;
    total.estimated += cell.baselineCostMicrodollars;
    daily.set(cell.day, total);
  }

  const unavailable = input.baselineUnavailable && hasUnestimatedPaidAnswers;
  let actual: number | null = null;
  let estimated: number | null = null;
  const days = input.estimate.days.map((day): PeriodSavingsDay => {
    let change: { actual: number; estimated: number } | null = null;
    if (!unavailable && builtEstimatedDays.has(day.day)) {
      change = daily.get(day.day) ?? { actual: 0, estimated: 0 };
      actual = (actual ?? 0) + change.actual;
      estimated = (estimated ?? 0) + change.estimated;
    }
    return {
      day: day.day,
      builtHourCount: day.coveredHours,
      expectedHourCount: day.expectedHours,
      partial: day.partial,
      actualAnswerCostMicrodollars: change?.actual ?? null,
      estimatedAnswerCostMicrodollars: change?.estimated ?? null,
      cumulativeActualAnswerCostMicrodollars: actual,
      cumulativeEstimatedAnswerCostMicrodollars: estimated,
    };
  });

  const savings = actual !== null && estimated !== null ? estimated - actual : null;
  return {
    summary: {
      actualAnswerCostMicrodollars: actual,
      estimatedAnswerCostMicrodollars: estimated,
      estimatedSavingsMicrodollars: savings,
      netSavingsMicrodollars:
        savings === null ? null : savings - input.attributableClassifierChargesMicrodollars,
    },
    days,
  };
}
