import { AUTO_ROUTER_MODEL_IDS } from '@kilocode/auto-routing-contracts';
import { type SessionClosedTurnReason } from '@kilocode/db/schema';
import { TASK_TYPE_CODES, TASK_TYPE_LABELS, type TaskTypeLabel } from '@kilocode/usage-contracts';

import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';

/**
 * Pure grouping of closed turns by selection and task type for one organization and period.
 * It reads no database: callers pass the closed turns, the usage attempts, the per-request label
 * attempts and the request labels, and get every group with observed billed cost per closed turn,
 * the competing-label totals of each selection and coverage. Nothing here is suppressed, so the whole result is internal
 * and not for display. Each policy choice is an explicit rule in `TurnGroupingRules`. It makes no
 * causal claim.
 */

export type ClosedTurnReason = SessionClosedTurnReason;

export type ClosedTurnInput = {
  kiloUserId: string;
  sessionId: string;
  /** The user message that started the turn. */
  turnMessageId: string;
  organizationId: string | null;
  /** ISO time of the recorded close. */
  closedAt: string;
  /** Reason of the recorded close. */
  reason: ClosedTurnReason;
  /** Client Auto flag at the start of the turn; null when not reported. */
  auto: boolean | null;
  /** Later user messages the turn continued under. */
  continuationMessageIds: readonly string[];
  /**
   * ISO time from which this turn's usage may begin, when that is earlier than the period start
   * minus `usageLookbackMs`, such as one lookback before its earliest continuation's close. It is
   * ignored when it does not parse or is not earlier.
   */
  usageStartAt?: string;
  /**
   * Internal: some of the turn's usage is older than its read could reach, so it is not in the
   * usage input and the turn's cost and requests are partly or fully missing. Counted in
   * `coverage.turnsWithUsageCutOff`; it changes nothing else.
   */
  usageCutOff?: boolean;
};

export type UsageAttemptInput = {
  /** The billed usage row id; each gateway attempt has its own. */
  id: string;
  kiloUserId: string;
  organizationId: string | null;
  /** ISO time the usage row was created. */
  createdAt: string;
  /** A finite integer; other values are counted in `coverage.invalidRows`. */
  costMicrodollars: number;
  hasError: boolean;
  /** Served model. */
  model: string | null;
  /** Saved Auto alias; null or empty when none was recorded. */
  autoModel: string | null;
  sessionId: string | null;
  /** The client's user message id for the request. */
  clientRequestId: string | null;
  /** Task type code recorded with an Auto decision. */
  taskTypeCode: number | null;
};

/** Links one usage attempt to the request claim it belongs to. */
export type LabelAttemptInput = {
  usageId: string;
  kiloUserId: string;
  requestClaim: string;
};

export type RequestLabelStatus = 'claimed' | 'labelled' | 'failed';

/** The label of one manual request, shared by all its attempts. */
export type RequestLabelInput = {
  kiloUserId: string;
  requestClaim: string;
  status: RequestLabelStatus;
  taskTypeCode: number | null;
};

/**
 * How a turn whose labelled attempts carry more than one label is typed. `firstLabelledRequest`
 * takes the label of the earliest labelled attempt, by creation time. Attempts created in the same
 * millisecond are ordered by usage id, which is deterministic but not their request order.
 */
export type CompetingLabelsRule = 'firstLabelledRequest' | 'mixed';

/** How a turn with labelled and unlabelled answer attempts is typed. */
export type PartialLabelsRule = 'mixed' | 'partial';

/**
 * `includeInCost`: errored billed attempts of a matched turn add to its cost and give selection
 * and label evidence, and a turn with only errored attempts has verified spend. `reportSeparately`:
 * they are reported only in the error fields, and a turn with only errored attempts is unmatched,
 * with its attempts in `coverage.errorOnlyUsage`.
 */
export type ErrorAttemptsRule = 'includeInCost' | 'reportSeparately';

/**
 * A partially matched turn shares at least one usage attempt with another closed turn, so its
 * spend is not fully verified. `reportAsUnmatched` keeps it out of the groups and counts it in
 * coverage; `includeMatchedSpend` groups it with only its unambiguous attempts.
 */
export type PartiallyMatchedTurnsRule = 'reportAsUnmatched' | 'includeMatchedSpend';

export type TurnGroupingRules = {
  competingLabels: CompetingLabelsRule;
  partialLabels: PartialLabelsRule;
  errorAttempts: ErrorAttemptsRule;
  partiallyMatchedTurns: PartiallyMatchedTurnsRule;
};

export const DEFAULT_TURN_GROUPING_RULES: Readonly<TurnGroupingRules> = {
  competingLabels: 'firstLabelledRequest',
  partialLabels: 'mixed',
  errorAttempts: 'includeInCost',
  partiallyMatchedTurns: 'reportAsUnmatched',
};

export type TurnGroupingInput = {
  organizationId: string;
  /** Turns closed in [start, end). */
  period: { start: string; end: string };
  /**
   * How long before the period start a matched turn's usage may begin. Usage in the lookback
   * counts only when it matches a turn closed in the period. A turn's `usageStartAt` widens its
   * own window further back; usage there matches only the turns whose window holds it.
   */
  usageLookbackMs: number;
  closedTurns: readonly ClosedTurnInput[];
  usage: readonly UsageAttemptInput[];
  labelAttempts: readonly LabelAttemptInput[];
  requestLabels: readonly RequestLabelInput[];
  /** Missing rules take `DEFAULT_TURN_GROUPING_RULES`. */
  rules?: Partial<TurnGroupingRules>;
  /** Count each group's distinct users in `distinctUsers`. Off by default. */
  countDistinctUsers?: boolean;
};

export type TurnSelection = 'autoEfficient' | 'autoFrontier' | 'manual' | 'unknown';

/**
 * `mixed`: labels compete under the `mixed` rule, or the turn is partially labelled under the
 * `mixed` rule. `partial`: partially labelled under the `partial` rule. `unknown`: no label.
 */
export type TurnTaskType = TaskTypeLabel | 'mixed' | 'partial' | 'unknown';

/** Cost figures are exact integer sums; the only division is per-turn cost, which is not rounded. */
export type TurnGroup = {
  selection: TurnSelection;
  taskType: TurnTaskType;
  closedTurns: number;
  completedTurns: number;
  answerRequests: number;
  /** Answer cost, plus errored attempts' cost under the `includeInCost` rule. */
  costMicrodollars: number;
  /**
   * Every turn in a group has verified spend, so this divides by `closedTurns`. It is not rounded
   * and can be fractional; rounding happens at display.
   */
  costPerClosedTurnMicrodollars: number;
  errorRequests: number;
  errorCostMicrodollars: number;
  /** Present only when `countDistinctUsers` is set. */
  distinctUsers?: number;
};

/** A selection's grouped turns over all its groups, and those whose labels compete. */
export type CompetingLabelTotals = {
  selection: TurnSelection;
  closedTurns: number;
  competingLabelTurns: number;
  costMicrodollars: number;
  competingLabelCostMicrodollars: number;
};

export type PartiallyMatchedTurns = {
  turns: number;
  /**
   * Unambiguous attempts of those turns. Under `reportAsUnmatched` their cost is counted nowhere
   * else; under `includeMatchedSpend` they are also counted in the groups, so these figures
   * overlap them.
   */
  requests: number;
  costMicrodollars: number;
};

export type UnmatchedUsage = { requests: number; costMicrodollars: number };

export type TurnGroupingCoverage = {
  closedTurns: number;
  completedTurns: number;
  /** Input rows repeating a turn key; only the first is used. */
  duplicateTurnRows: number;
  /** Rows of the organization that cannot be read. They are counted here and used nowhere else. */
  invalidRows: {
    /** Closed turns whose `closedAt` does not parse. */
    turnsWithInvalidCloseTime: number;
    /** Usage rows whose `createdAt` does not parse. */
    usageWithInvalidCreationTime: number;
    /** Usage rows in the usage window whose cost is not a finite integer. */
    usageWithInvalidCost: number;
  };
  /** Closed turns with no verified spend and no shared usage. They are in no group. */
  unmatchedTurns: number;
  /**
   * Internal: closed turns with `usageCutOff`, whose cost and requests are partly or fully
   * missing. Each turn counts once, whether it is also grouped, unmatched or partially matched.
   */
  turnsWithUsageCutOff: number;
  /** Unmatched turns that matched only errored attempts, under the `reportSeparately` rule. */
  errorOnlyTurns: number;
  /**
   * The attempts of `errorOnlyTurns`, so groups and coverage reconcile to period usage. Their
   * cost is counted nowhere else; zero under `includeInCost`.
   */
  errorOnlyUsage: UnmatchedUsage;
  /**
   * Turns sharing usage with another closed turn. Under `reportAsUnmatched` they are in no group;
   * under `includeMatchedSpend` they are grouped and their figures here are informational.
   */
  partiallyMatchedTurns: PartiallyMatchedTurns;
  /** Turns with verified spend whose labelled attempts carry more than one label. */
  competingLabelTurns: number;
  /** Turns with verified spend that have labelled and unlabelled answer attempts. */
  partiallyLabelledTurns: number;
  selectionUnknown: {
    /** A matched answer request has a saved alias other than Efficient or Frontier. */
    otherAlias: number;
    /** Matched answer requests carry more than one selection. */
    mixedSelections: number;
    /** The client did not report its Auto flag. */
    missingClientFlag: number;
    /** The client Auto flag disagrees with the saved alias. */
    clientFlagDisagrees: number;
  };
  answerRequests: number;
  labelledAnswerRequests: number;
  unlabelledAnswerRequests: number;
  /** Manual labels found for matched attempts that carry an Auto alias; ignored. */
  manualLabelsOnAutoRequests: number;
  /** Answer usage created in the period that matched no closed turn. */
  unmatchedAnswerUsage: {
    missingSession: UnmatchedUsage;
    missingClientRequestId: UnmatchedUsage;
    /** Matched more than one closed turn, so attributed to none. */
    ambiguousTurn: UnmatchedUsage;
    /** In a session that has a turn closed in the period. */
    noTurnInSessionWithTurns: UnmatchedUsage;
    /** In a session with no turn closed in the period, such as an erased account's. */
    noTurnInOtherSessions: UnmatchedUsage;
  };
  unmatchedErrorUsage: UnmatchedUsage;
  classifierUsage: UnmatchedUsage;
};

/** Internal: every group, unsuppressed, so not for display. */
export type TurnGrouping = {
  /** Ordered by selection, then task type. */
  groups: TurnGroup[];
  /** Ordered by selection; a selection with no grouped turn has no row. */
  competingLabelsBySelection: CompetingLabelTotals[];
  coverage: TurnGroupingCoverage;
  rules: TurnGroupingRules;
};

const AUTO_ALIAS_SELECTION: ReadonlyMap<string, TurnSelection> = new Map([
  [AUTO_ROUTER_MODEL_IDS.efficient, 'autoEfficient'],
  [AUTO_ROUTER_MODEL_IDS.frontier, 'autoFrontier'],
]);

const SELECTION_ORDER: readonly TurnSelection[] = [
  'autoEfficient',
  'autoFrontier',
  'manual',
  'unknown',
];
const TASK_TYPE_ORDER: readonly TurnTaskType[] = [
  ...TASK_TYPE_LABELS,
  'mixed',
  'partial',
  'unknown',
];

type RequestSelection = TurnSelection | 'otherAlias';

type TurnAttempt = {
  id: string;
  createdAtMs: number;
  selection: RequestSelection;
  label: TaskTypeLabel | null;
  cost: number;
  hasError: boolean;
};

type TurnState = {
  turn: ClosedTurnInput;
  usageStartMs: number;
  attempts: TurnAttempt[];
  sharesUsage: boolean;
};

function key(...parts: string[]): string {
  return parts.join('\u0000');
}

function requestSelection(row: UsageAttemptInput): RequestSelection {
  if (row.autoModel === null || row.autoModel === '') return 'manual';
  return AUTO_ALIAS_SELECTION.get(row.autoModel) ?? 'otherAlias';
}

const TASK_TYPE_BY_CODE = new Map<number, TaskTypeLabel>(
  TASK_TYPE_LABELS.map(label => [TASK_TYPE_CODES[label], label])
);

function taskTypeLabel(code: number | null): TaskTypeLabel | null {
  return code === null ? null : (TASK_TYPE_BY_CODE.get(code) ?? null);
}

function emptyUnmatched(): UnmatchedUsage {
  return { requests: 0, costMicrodollars: 0 };
}

function add(bucket: UnmatchedUsage, row: UsageAttemptInput) {
  bucket.requests += 1;
  bucket.costMicrodollars += row.costMicrodollars;
}

function turnSelection(
  evidence: readonly TurnAttempt[],
  turn: ClosedTurnInput,
  coverage: TurnGroupingCoverage
): TurnSelection {
  const selections = new Set(evidence.map(attempt => attempt.selection));
  if (selections.has('otherAlias')) {
    coverage.selectionUnknown.otherAlias += 1;
    return 'unknown';
  }
  if (selections.size > 1) {
    coverage.selectionUnknown.mixedSelections += 1;
    return 'unknown';
  }
  const [selection] = [...selections] as TurnSelection[];
  if (turn.auto === null) {
    coverage.selectionUnknown.missingClientFlag += 1;
    return 'unknown';
  }
  if (turn.auto !== (selection !== 'manual')) {
    coverage.selectionUnknown.clientFlagDisagrees += 1;
    return 'unknown';
  }
  return selection;
}

/** By creation time; attempts created in the same millisecond are ordered by usage id. */
function byCreation(a: TurnAttempt, b: TurnAttempt): number {
  return a.createdAtMs - b.createdAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Agreeing labels count once. A partially labelled turn follows the partial rule before the
 * competing rule applies. An errored attempt without a label does not make a turn partial.
 */
function turnTaskType(
  evidence: readonly TurnAttempt[],
  rules: TurnGroupingRules,
  coverage: TurnGroupingCoverage
): { taskType: TurnTaskType; competing: boolean } {
  const labels = new Set<TaskTypeLabel>();
  let first: TurnAttempt | undefined;
  let unlabelledAnswer = false;
  for (const attempt of evidence) {
    if (attempt.label === null) {
      if (!attempt.hasError) unlabelledAnswer = true;
      continue;
    }
    labels.add(attempt.label);
    if (first === undefined || byCreation(attempt, first) < 0) first = attempt;
  }
  const partial = labels.size > 0 && unlabelledAnswer;
  const competing = labels.size > 1;
  if (competing) coverage.competingLabelTurns += 1;
  if (partial) coverage.partiallyLabelledTurns += 1;
  if (first === undefined || first.label === null) return { taskType: 'unknown', competing };
  if (partial) return { taskType: rules.partialLabels, competing };
  if (competing && rules.competingLabels === 'mixed') return { taskType: 'mixed', competing };
  return { taskType: first.label, competing };
}

function resolveRules(rules: Partial<TurnGroupingRules> | undefined): TurnGroupingRules {
  const given = rules ?? {};
  return {
    competingLabels: given.competingLabels ?? DEFAULT_TURN_GROUPING_RULES.competingLabels,
    partialLabels: given.partialLabels ?? DEFAULT_TURN_GROUPING_RULES.partialLabels,
    errorAttempts: given.errorAttempts ?? DEFAULT_TURN_GROUPING_RULES.errorAttempts,
    partiallyMatchedTurns:
      given.partiallyMatchedTurns ?? DEFAULT_TURN_GROUPING_RULES.partiallyMatchedTurns,
  };
}

function emptyCoverage(): TurnGroupingCoverage {
  return {
    closedTurns: 0,
    completedTurns: 0,
    duplicateTurnRows: 0,
    invalidRows: {
      turnsWithInvalidCloseTime: 0,
      usageWithInvalidCreationTime: 0,
      usageWithInvalidCost: 0,
    },
    unmatchedTurns: 0,
    turnsWithUsageCutOff: 0,
    errorOnlyTurns: 0,
    errorOnlyUsage: emptyUnmatched(),
    partiallyMatchedTurns: { turns: 0, requests: 0, costMicrodollars: 0 },
    competingLabelTurns: 0,
    partiallyLabelledTurns: 0,
    selectionUnknown: {
      otherAlias: 0,
      mixedSelections: 0,
      missingClientFlag: 0,
      clientFlagDisagrees: 0,
    },
    answerRequests: 0,
    labelledAnswerRequests: 0,
    unlabelledAnswerRequests: 0,
    manualLabelsOnAutoRequests: 0,
    unmatchedAnswerUsage: {
      missingSession: emptyUnmatched(),
      missingClientRequestId: emptyUnmatched(),
      ambiguousTurn: emptyUnmatched(),
      noTurnInSessionWithTurns: emptyUnmatched(),
      noTurnInOtherSessions: emptyUnmatched(),
    },
    unmatchedErrorUsage: emptyUnmatched(),
    classifierUsage: emptyUnmatched(),
  };
}

export function groupClosedTurns(input: TurnGroupingInput): TurnGrouping {
  const startMs = Date.parse(input.period.start);
  const endMs = Date.parse(input.period.end);
  if (!(startMs < endMs)) throw new Error('period start must be before its end');
  if (!(input.usageLookbackMs >= 0)) throw new Error('usage lookback must not be negative');
  const rules = resolveRules(input.rules);
  const usageStartMs = startMs - input.usageLookbackMs;
  let earliestUsageStartMs = usageStartMs;
  const coverage = emptyCoverage();

  const turns = new Map<string, TurnState>();
  const turnsByMessage = new Map<string, TurnState[]>();
  const sessionsWithTurns = new Set<string>();
  for (const turn of input.closedTurns) {
    if (turn.organizationId !== input.organizationId) continue;
    const closedMs = Date.parse(turn.closedAt);
    if (Number.isNaN(closedMs)) {
      coverage.invalidRows.turnsWithInvalidCloseTime += 1;
      continue;
    }
    if (closedMs < startMs || closedMs >= endMs) continue;
    const turnKey = key(turn.kiloUserId, turn.sessionId, turn.turnMessageId);
    if (turns.has(turnKey)) {
      coverage.duplicateTurnRows += 1;
      continue;
    }
    const ownStartMs = turn.usageStartAt === undefined ? NaN : Date.parse(turn.usageStartAt);
    const turnUsageStartMs = ownStartMs < usageStartMs ? ownStartMs : usageStartMs;
    earliestUsageStartMs = Math.min(earliestUsageStartMs, turnUsageStartMs);
    const state: TurnState = {
      turn,
      usageStartMs: turnUsageStartMs,
      attempts: [],
      sharesUsage: false,
    };
    turns.set(turnKey, state);
    sessionsWithTurns.add(key(turn.kiloUserId, turn.sessionId));
    for (const messageId of new Set([turn.turnMessageId, ...turn.continuationMessageIds])) {
      const messageKey = key(turn.kiloUserId, turn.sessionId, messageId);
      const matches = turnsByMessage.get(messageKey);
      if (matches) matches.push(state);
      else turnsByMessage.set(messageKey, [state]);
    }
  }

  const labels = new Map<string, RequestLabelInput>();
  for (const label of input.requestLabels) {
    if (label.status !== 'labelled') continue;
    labels.set(key(label.kiloUserId, label.requestClaim), label);
  }
  const claimsByUsage = new Map<string, LabelAttemptInput>();
  for (const attempt of input.labelAttempts) {
    if (!claimsByUsage.has(attempt.usageId)) claimsByUsage.set(attempt.usageId, attempt);
  }
  const manualLabel = (row: UsageAttemptInput): RequestLabelInput | undefined => {
    const attempt = claimsByUsage.get(row.id);
    if (!attempt || attempt.kiloUserId !== row.kiloUserId) return undefined;
    return labels.get(key(row.kiloUserId, attempt.requestClaim));
  };

  /** The turns whose message the row names and whose usage window holds it. */
  const messageMatches = (row: UsageAttemptInput, createdMs: number): TurnState[] =>
    row.sessionId !== null && row.clientRequestId !== null
      ? (turnsByMessage.get(key(row.kiloUserId, row.sessionId, row.clientRequestId)) ?? []).filter(
          state => createdMs >= state.usageStartMs
        )
      : [];

  const seenUsage = new Set<string>();
  for (const row of input.usage) {
    if (row.organizationId !== input.organizationId) continue;
    const createdMs = Date.parse(row.createdAt);
    if (Number.isNaN(createdMs)) {
      if (seenUsage.has(row.id)) continue;
      seenUsage.add(row.id);
      coverage.invalidRows.usageWithInvalidCreationTime += 1;
      continue;
    }
    if (createdMs < earliestUsageStartMs || createdMs >= endMs) continue;
    const matches = messageMatches(row, createdMs);
    if (createdMs < usageStartMs && matches.length === 0) continue;
    if (seenUsage.has(row.id)) continue;
    seenUsage.add(row.id);
    if (!Number.isInteger(row.costMicrodollars)) {
      coverage.invalidRows.usageWithInvalidCost += 1;
      continue;
    }
    const inPeriod = createdMs >= startMs;

    if (row.model === ROUTING_CLASSIFIER_MODEL) {
      if (inPeriod) add(coverage.classifierUsage, row);
      continue;
    }

    if (matches.length > 1) for (const shared of matches) shared.sharesUsage = true;
    const [state] = matches;
    if (matches.length !== 1 || state === undefined) {
      if (!inPeriod) continue;
      if (row.hasError) add(coverage.unmatchedErrorUsage, row);
      else if (row.sessionId === null) add(coverage.unmatchedAnswerUsage.missingSession, row);
      else if (row.clientRequestId === null)
        add(coverage.unmatchedAnswerUsage.missingClientRequestId, row);
      else if (matches.length > 1) add(coverage.unmatchedAnswerUsage.ambiguousTurn, row);
      else if (sessionsWithTurns.has(key(row.kiloUserId, row.sessionId)))
        add(coverage.unmatchedAnswerUsage.noTurnInSessionWithTurns, row);
      else add(coverage.unmatchedAnswerUsage.noTurnInOtherSessions, row);
      continue;
    }

    const selection = requestSelection(row);
    const manual = manualLabel(row);
    let label: TaskTypeLabel | null;
    if (selection === 'manual') {
      label = manual ? taskTypeLabel(manual.taskTypeCode) : null;
    } else {
      if (manual) coverage.manualLabelsOnAutoRequests += 1;
      label = taskTypeLabel(row.taskTypeCode);
    }
    state.attempts.push({
      id: row.id,
      createdAtMs: createdMs,
      selection,
      label,
      cost: row.costMicrodollars,
      hasError: row.hasError,
    });
    if (row.hasError) continue;
    coverage.answerRequests += 1;
    if (label === null) coverage.unlabelledAnswerRequests += 1;
    else coverage.labelledAnswerRequests += 1;
  }

  const groups = new Map<string, TurnGroup>();
  const groupUsers = new Map<TurnGroup, Set<string>>();
  const competingTotals = new Map<TurnSelection, CompetingLabelTotals>();
  for (const state of turns.values()) {
    const completed = state.turn.reason === 'completed';
    coverage.closedTurns += 1;
    if (completed) coverage.completedTurns += 1;
    if (state.turn.usageCutOff === true) coverage.turnsWithUsageCutOff += 1;
    const answers = state.attempts.filter(attempt => !attempt.hasError);
    const errors = state.attempts.filter(attempt => attempt.hasError);
    const evidence = rules.errorAttempts === 'includeInCost' ? state.attempts : answers;
    if (state.sharesUsage) {
      const partial = coverage.partiallyMatchedTurns;
      partial.turns += 1;
      partial.requests += state.attempts.length;
      for (const attempt of state.attempts) partial.costMicrodollars += attempt.cost;
      if (rules.partiallyMatchedTurns === 'reportAsUnmatched' || evidence.length === 0) continue;
    } else if (evidence.length === 0) {
      coverage.unmatchedTurns += 1;
      if (errors.length > 0) {
        coverage.errorOnlyTurns += 1;
        coverage.errorOnlyUsage.requests += errors.length;
        for (const attempt of errors) coverage.errorOnlyUsage.costMicrodollars += attempt.cost;
      }
      continue;
    }
    const selection = turnSelection(evidence, state.turn, coverage);
    const { taskType, competing } = turnTaskType(evidence, rules, coverage);
    const cost = evidence.reduce((sum, attempt) => sum + attempt.cost, 0);
    const groupKey = key(selection, taskType);
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        selection,
        taskType,
        closedTurns: 0,
        completedTurns: 0,
        answerRequests: 0,
        costMicrodollars: 0,
        costPerClosedTurnMicrodollars: 0,
        errorRequests: 0,
        errorCostMicrodollars: 0,
      };
      groups.set(groupKey, group);
    }
    group.closedTurns += 1;
    if (completed) group.completedTurns += 1;
    group.answerRequests += answers.length;
    group.costMicrodollars += cost;
    group.errorRequests += errors.length;
    for (const attempt of errors) group.errorCostMicrodollars += attempt.cost;
    if (input.countDistinctUsers) {
      let users = groupUsers.get(group);
      if (!users) groupUsers.set(group, (users = new Set()));
      users.add(state.turn.kiloUserId);
    }

    let totals = competingTotals.get(selection);
    if (!totals) {
      totals = {
        selection,
        closedTurns: 0,
        competingLabelTurns: 0,
        costMicrodollars: 0,
        competingLabelCostMicrodollars: 0,
      };
      competingTotals.set(selection, totals);
    }
    totals.closedTurns += 1;
    totals.costMicrodollars += cost;
    if (competing) {
      totals.competingLabelTurns += 1;
      totals.competingLabelCostMicrodollars += cost;
    }
  }

  const sorted = [...groups.values()].sort(
    (a, b) =>
      SELECTION_ORDER.indexOf(a.selection) - SELECTION_ORDER.indexOf(b.selection) ||
      TASK_TYPE_ORDER.indexOf(a.taskType) - TASK_TYPE_ORDER.indexOf(b.taskType)
  );
  for (const group of sorted) {
    group.costPerClosedTurnMicrodollars = group.costMicrodollars / group.closedTurns;
    const users = groupUsers.get(group);
    if (users) group.distinctUsers = users.size;
  }
  const competingLabelsBySelection = SELECTION_ORDER.flatMap(selection => {
    const totals = competingTotals.get(selection);
    return totals ? [totals] : [];
  });
  return { groups: sorted, competingLabelsBySelection, coverage, rules };
}
