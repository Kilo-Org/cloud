import {
  DEFAULT_TURN_GROUPING_RULES,
  groupClosedTurns,
  type CompetingLabelTotals,
  type TurnGroup,
  type TurnGroupingCoverage,
  type TurnGroupingInput,
  type TurnGroupingRules,
  type TurnSelection,
  type TurnTaskType,
} from './turn-grouping';

/**
 * Comparison of closed turns by selection and task type, built on `groupClosedTurns`, with
 * small groups suppressed. The result has two parts with their own types: `display`, which holds
 * only the visible comparison groups, and `internal`, which holds everything from which hidden
 * figures could be worked out. Only `display` may be mapped to a procedure or shown.
 */

export type TurnComparisonRules = TurnGroupingRules & {
  /**
   * Minimum distinct closed turns on each displayed side of a task type's comparison, applied per
   * Auto tier. An Auto tier group is shown only when it and the task type's manual group both meet
   * it. The manual group is shown only when it meets it and at least one Auto tier group is shown,
   * so a task type with no qualifying Auto tier shows neither side. An `unknown` selection group,
   * which is not part of a comparison, must meet it on its own. A side with no turns is below any
   * positive minimum. `0` suppresses nothing.
   */
  minimumGroupTurns: number;
  /** The same minimum for distinct users, or null to apply none. */
  minimumGroupUsers: number | null;
};

export const DEFAULT_TURN_COMPARISON_RULES: Readonly<TurnComparisonRules> = {
  ...DEFAULT_TURN_GROUPING_RULES,
  minimumGroupTurns: 10,
  minimumGroupUsers: null,
};

export type TurnComparisonInput = Omit<TurnGroupingInput, 'rules' | 'countDistinctUsers'> & {
  /** Missing rules take `DEFAULT_TURN_COMPARISON_RULES`. */
  rules?: Partial<TurnComparisonRules>;
};

/** A visible group. Its figures cover its own turns only, never a hidden group's. */
export type TurnComparisonDisplayGroup = {
  selection: TurnSelection;
  taskType: TurnTaskType;
  closedTurns: number;
  completedTurns: number;
  answerRequests: number;
  costMicrodollars: number;
  /** Not rounded; rounding happens at display. */
  costPerClosedTurnMicrodollars: number;
  errorRequests: number;
  errorCostMicrodollars: number;
};

/**
 * The only part that may be displayed. It has the visible groups and no totals, coverage or
 * counts that include hidden groups, so no combination of its fields gives a suppressed count.
 */
export type TurnComparisonDisplay = {
  /** Ordered by selection, then task type. */
  groups: TurnComparisonDisplayGroup[];
};

/**
 * How often each selection's grouped turns had competing labels, and their share of its spend,
 * over all its groups, visible or not.
 */
export type CompetingLabelsBySelection = CompetingLabelTotals & {
  competingLabelTurnShare: number;
  /** Null when the selection has no spend. */
  competingLabelSpendShare: number | null;
};

/** What the minimum group size left out. */
export type TurnComparisonSuppression = {
  groups: number;
  closedTurns: number;
};

/**
 * Not for display: coverage totals, the per-selection competing-label rows and the suppressed
 * counts all include hidden groups, so they can reveal hidden figures by subtraction.
 */
export type TurnComparisonInternal = {
  rules: TurnComparisonRules;
  coverage: TurnGroupingCoverage;
  competingLabelsBySelection: CompetingLabelsBySelection[];
  suppressed: TurnComparisonSuppression;
};

export type TurnComparison = {
  display: TurnComparisonDisplay;
  internal: TurnComparisonInternal;
};

function resolveMinimums(rules: Partial<TurnComparisonRules> | undefined) {
  const minimumGroupTurns =
    rules?.minimumGroupTurns ?? DEFAULT_TURN_COMPARISON_RULES.minimumGroupTurns;
  const minimumGroupUsers =
    rules?.minimumGroupUsers === undefined
      ? DEFAULT_TURN_COMPARISON_RULES.minimumGroupUsers
      : rules.minimumGroupUsers;
  if (!Number.isInteger(minimumGroupTurns) || minimumGroupTurns < 0) {
    throw new Error('minimum group turns must be a non-negative integer');
  }
  if (
    minimumGroupUsers !== null &&
    (!Number.isInteger(minimumGroupUsers) || minimumGroupUsers < 1)
  ) {
    throw new Error('minimum group users must be a positive integer or null');
  }
  return { minimumGroupTurns, minimumGroupUsers };
}

function displayGroup(group: TurnGroup): TurnComparisonDisplayGroup {
  return {
    selection: group.selection,
    taskType: group.taskType,
    closedTurns: group.closedTurns,
    completedTurns: group.completedTurns,
    answerRequests: group.answerRequests,
    costMicrodollars: group.costMicrodollars,
    costPerClosedTurnMicrodollars: group.costPerClosedTurnMicrodollars,
    errorRequests: group.errorRequests,
    errorCostMicrodollars: group.errorCostMicrodollars,
  };
}

export function buildTurnComparison(input: TurnComparisonInput): TurnComparison {
  const minimums = resolveMinimums(input.rules);
  const grouping = groupClosedTurns({
    ...input,
    rules: {
      competingLabels: input.rules?.competingLabels,
      partialLabels: input.rules?.partialLabels,
      errorAttempts: input.rules?.errorAttempts,
      partiallyMatchedTurns: input.rules?.partiallyMatchedTurns,
    },
    countDistinctUsers: minimums.minimumGroupUsers !== null,
  });

  const groupsByKey = new Map(
    grouping.groups.map(group => [`${group.selection}\u0000${group.taskType}`, group])
  );
  const groupMeets = (selection: TurnSelection, taskType: TurnTaskType): boolean => {
    const group = groupsByKey.get(`${selection}\u0000${taskType}`);
    return (
      (group?.closedTurns ?? 0) >= minimums.minimumGroupTurns &&
      (minimums.minimumGroupUsers === null ||
        (group?.distinctUsers ?? 0) >= minimums.minimumGroupUsers)
    );
  };
  const visible = ({ selection, taskType }: TurnGroup): boolean => {
    if (!groupMeets(selection, taskType)) return false;
    if (selection === 'unknown') return true;
    if (selection !== 'manual') return groupMeets('manual', taskType);
    return groupMeets('autoEfficient', taskType) || groupMeets('autoFrontier', taskType);
  };

  const suppressed: TurnComparisonSuppression = { groups: 0, closedTurns: 0 };
  const shown: TurnComparisonDisplayGroup[] = [];
  for (const group of grouping.groups) {
    if (visible(group)) {
      shown.push(displayGroup(group));
    } else {
      suppressed.groups += 1;
      suppressed.closedTurns += group.closedTurns;
    }
  }

  const competingLabelsBySelection = grouping.competingLabelsBySelection.map(totals => ({
    ...totals,
    competingLabelTurnShare: totals.competingLabelTurns / totals.closedTurns,
    competingLabelSpendShare:
      totals.costMicrodollars === 0
        ? null
        : totals.competingLabelCostMicrodollars / totals.costMicrodollars,
  }));

  return {
    display: { groups: shown },
    internal: {
      rules: { ...grouping.rules, ...minimums },
      coverage: grouping.coverage,
      competingLabelsBySelection,
      suppressed,
    },
  };
}
