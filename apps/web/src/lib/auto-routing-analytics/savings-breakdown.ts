import type { AutoRouter } from '@kilocode/auto-routing-contracts';
import type { SavingsBaseline } from '@/lib/usage-analytics/savings-baseline';
import {
  estimateDailySavings,
  type SavingsAnswerRow,
  type SavingsCell,
  type SavingsDayCoverage,
  type SavingsEstimate,
} from './savings-estimate';

/** A savings answer row carrying the value of the selected dimension, such as a mode or a served model. */
export type SavingsBreakdownAnswerRow = SavingsAnswerRow & { value: string | null };

export const UNKNOWN_BREAKDOWN_LABEL = 'unknown';
export const DEFAULT_BREAKDOWN_LIMIT = 100;

export type SavingsBreakdownGroup = {
  /** The dimension value, `unknown` when it is missing, or null for the remainder group. */
  label: string | null;
  /**
   * Billed cost of the group over the covered days of the period, including spend that could not be estimated
   * and so never reaches a cell (unknown subtask or no baseline router); the ranking key.
   */
  billedCostMicrodollars: number;
  cells: SavingsCell[];
  notEstimatedCostMicrodollars: number;
};

export type SavingsBreakdown = {
  /** The ungrouped estimate of the same answers, which the groups add up to. */
  totals: SavingsEstimate;
  groups: SavingsBreakdownGroup[];
};

type EstimateInput = {
  coverage: readonly SavingsDayCoverage[];
  baselines: Readonly<Record<AutoRouter, SavingsBaseline | null>>;
  dataAvailableSince: string | null;
};

type LabelAnswers = { rows: SavingsAnswerRow[]; billedCostMicrodollars: number };

function estimateGroup(
  label: string | null,
  { rows, billedCostMicrodollars }: LabelAnswers,
  input: EstimateInput & { answeredCellsOnly: boolean }
): SavingsBreakdownGroup {
  const estimate = estimateDailySavings({ ...input, answers: rows });
  return {
    label,
    billedCostMicrodollars,
    cells: estimate.cells,
    notEstimatedCostMicrodollars: estimate.notEstimatedCostMicrodollars,
  };
}

function compareLabels(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Splits the daily savings estimate by one dimension. Each group is `estimateDailySavings` over
 * the answers with that value, so per-answer baseline rounding makes the groups' cells and
 * not-estimated figures add up exactly to `totals` for every day, subtask and router.
 *
 * Groups are ranked once over the whole period by all billed cost, including spend that could
 * not be estimated, descending, ties by label. The first `limit` are kept; the rest are estimated
 * together as one remainder group with a null label, so no answer is dropped. A missing value is
 * labelled `unknown`; a dimension value that is literally `unknown` groups with the missing values.
 * A value whose answers all fall on uncovered days forms no group.
 */
export function estimateSavingsBreakdown(
  input: EstimateInput & {
    answers: readonly SavingsBreakdownAnswerRow[];
    limit?: number;
    answeredGroupCellsOnly?: boolean;
  }
): SavingsBreakdown {
  const {
    answers,
    limit = DEFAULT_BREAKDOWN_LIMIT,
    answeredGroupCellsOnly = false,
    ...estimateInput
  } = input;
  const groupInput = { ...estimateInput, answeredCellsOnly: answeredGroupCellsOnly };
  // Answers on uncovered days count nowhere, so a label with only such answers forms no group.
  // Every other answer's cost reaches the group's billed figure, in a cell or not.
  const coveredDays = new Set(
    estimateInput.coverage.filter(c => c.coveredHours > 0).map(c => c.day)
  );
  const byLabel = new Map<string, LabelAnswers>();
  for (const { value, ...answer } of answers) {
    if (!coveredDays.has(answer.day)) continue;
    const label = value ?? UNKNOWN_BREAKDOWN_LABEL;
    let group = byLabel.get(label);
    if (!group) {
      group = { rows: [], billedCostMicrodollars: 0 };
      byLabel.set(label, group);
    }
    group.rows.push(answer);
    group.billedCostMicrodollars += answer.answerCostMicrodollars;
  }

  // Rank on the billed figure alone and estimate only the kept groups and the remainder.
  const ranked = [...byLabel.entries()].sort(
    ([labelA, a], [labelB, b]) =>
      b.billedCostMicrodollars - a.billedCostMicrodollars || compareLabels(labelA, labelB)
  );
  const groups = ranked
    .slice(0, limit)
    .map(([label, group]) => estimateGroup(label, group, groupInput));
  const rest = ranked.slice(limit);
  if (rest.length > 0) {
    const remainder = {
      rows: rest.flatMap(([, group]) => group.rows),
      billedCostMicrodollars: rest.reduce(
        (sum, [, group]) => sum + group.billedCostMicrodollars,
        0
      ),
    };
    groups.push(estimateGroup(null, remainder, groupInput));
  }

  return { totals: estimateDailySavings({ ...estimateInput, answers }), groups };
}
