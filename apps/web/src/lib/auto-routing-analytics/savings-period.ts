import type { AutoRouter } from '@kilocode/auto-routing-contracts';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  estimateDailySavings,
  savingsRouter,
  type SavingsAnswerRow,
  type SavingsDayCoverage,
  type SavingsEstimate,
} from './savings-estimate';

/** Classifier charges of one Auto alias, from the savings row source. */
export type ClassifierChargeRow = {
  autoModel: string | null;
  chargesMicrodollars: number;
  /** The part of the charges missing a task or subtask label. */
  unlabelledChargesMicrodollars: number;
};

export type ClassifierCharges = {
  chargesMicrodollars: number;
  unlabelledChargesMicrodollars: number;
};

/**
 * Classifier charges per router, by the same alias rule as the answers (`savingsRouter`).
 * Charges whose alias has no router are reported once as `unattributed`, never split.
 */
export type PeriodClassifierCharges = {
  routers: Record<AutoRouter, ClassifierCharges>;
  unattributed: ClassifierCharges;
};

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
 * - A router's estimate is unavailable when it has paid answers (`answers` attributed to it by
 *   `savingsRouter`, labelled or not) on an estimated day with built hours, and none of them
 *   could be estimated, whether its baseline lookup failed or no answer matched a pair. Its
 *   actual and estimated costs, estimated savings and net savings are then null on every day
 *   and in the summary; its billed cost stays only in `notEstimatedCostMicrodollars`. A router
 *   with some matched answers keeps the matched totals, and one without paid answers keeps zeros.
 */
export function buildPeriodSavings(input: {
  estimate: SavingsEstimate;
  /** The answer rows `estimate` was computed from. */
  answers: readonly SavingsAnswerRow[];
  dataAvailableSince: string | null;
  attributableClassifierChargesMicrodollars: Record<AutoRouter, number>;
}): PeriodSavings {
  const days = input.estimate.days;
  const builtHourCount = days.reduce((sum, day) => sum + day.coveredHours, 0);
  const expectedHourCount = days.reduce((sum, day) => sum + day.expectedHours, 0);
  const forRouter = (router: AutoRouter) =>
    buildRouterSavings({
      estimate: input.estimate,
      answers: input.answers,
      router,
      dataAvailableSince: input.dataAvailableSince,
      attributableClassifierChargesMicrodollars:
        input.attributableClassifierChargesMicrodollars[router],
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
  answers: readonly SavingsAnswerRow[];
  router: AutoRouter;
  dataAvailableSince: string | null;
  attributableClassifierChargesMicrodollars: number;
}): PeriodRouterSavings {
  const firstEstimatedDay = input.dataAvailableSince?.slice(0, 10) ?? null;
  const builtEstimatedDays = new Set(
    input.estimate.days
      .filter(day => firstEstimatedDay !== null && day.day >= firstEstimatedDay)
      .filter(day => day.coveredHours > 0)
      .map(day => day.day)
  );
  const daily = new Map<string, { actual: number; estimated: number }>();
  let hasEstimatedAnswers = false;
  for (const cell of input.estimate.cells) {
    if (cell.router !== input.router || cell.baselineCostMicrodollars === null) continue;
    if (builtEstimatedDays.has(cell.day) && (cell.answerCount ?? 0) > 0) {
      hasEstimatedAnswers = true;
    }
    const total = daily.get(cell.day) ?? { actual: 0, estimated: 0 };
    total.actual += cell.billedCostMicrodollars ?? 0;
    total.estimated += cell.baselineCostMicrodollars;
    daily.set(cell.day, total);
  }

  const hasPaidAnswers = input.answers.some(
    answer =>
      savingsRouter(answer.autoModel) === input.router &&
      answer.answerCostMicrodollars > 0 &&
      builtEstimatedDays.has(answer.day)
  );
  const unavailable = hasPaidAnswers && !hasEstimatedAnswers;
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

export function classifierChargesByRouter(
  rows: readonly ClassifierChargeRow[]
): PeriodClassifierCharges {
  const empty = () => ({ chargesMicrodollars: 0, unlabelledChargesMicrodollars: 0 });
  const charges: PeriodClassifierCharges = {
    routers: { efficient: empty(), frontier: empty() },
    unattributed: empty(),
  };
  for (const row of rows) {
    const router = savingsRouter(row.autoModel);
    const total = router === null ? charges.unattributed : charges.routers[router];
    total.chargesMicrodollars += row.chargesMicrodollars;
    total.unlabelledChargesMicrodollars += row.unlabelledChargesMicrodollars;
  }
  return charges;
}

/**
 * The period savings of one `savingsRead` result, from the same answers as its estimate. A router's
 * attributable classifier charges are its `classifierChargesByRouter` total.
 */
export function estimatePeriodSavings(input: {
  answers: readonly SavingsAnswerRow[];
  coverage: readonly SavingsDayCoverage[];
  classifierCharges: readonly ClassifierChargeRow[];
  baselines: Readonly<Record<AutoRouter, SavingsBaseline | null>>;
  dataAvailableSince: string | null;
}): {
  estimate: SavingsEstimate;
  period: PeriodSavings;
  classifierCharges: PeriodClassifierCharges;
} {
  const { baselines, dataAvailableSince } = input;
  const estimate = estimateDailySavings({
    answers: input.answers,
    coverage: input.coverage,
    baselines,
    dataAvailableSince,
  });
  const classifierCharges = classifierChargesByRouter(input.classifierCharges);
  const period = buildPeriodSavings({
    estimate,
    answers: input.answers,
    dataAvailableSince,
    attributableClassifierChargesMicrodollars: {
      efficient: classifierCharges.routers.efficient.chargesMicrodollars,
      frontier: classifierCharges.routers.frontier.chargesMicrodollars,
    },
  });
  return { estimate, period, classifierCharges };
}
