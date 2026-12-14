import type { AutoRoutingDecisionResponse } from '@kilocode/auto-routing-contracts';
import {
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_CANDIDATES_MAX_LENGTH,
  ROUTING_OUTCOME_CODES,
  ROUTING_MODE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  DecisionRoutingUsageSchema,
  RoutingCandidateSchema,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
  type AnswerRoutingUsage,
  type DecisionRoutingUsage,
  type RoutingCandidate,
} from './routing-metadata';

const LABEL_SOURCE_CODES = {
  fresh: CLASSIFICATION_SOURCE_CODES.fresh,
  cached: CLASSIFICATION_SOURCE_CODES.cache,
  sticky: CLASSIFICATION_SOURCE_CODES.sticky,
} as const;

function toUsageCandidates(candidates: readonly RoutingCandidate[] | null | undefined) {
  if (!candidates || candidates.length > ROUTING_CANDIDATES_MAX_LENGTH) return null;
  if (candidates.length === 0) return [];

  const valid: RoutingCandidate[] = [];
  for (const candidate of candidates) {
    const parsed = RoutingCandidateSchema.safeParse(candidate);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid.length > 0 ? valid : null;
}

/**
 * Copy only decision-time reporting fields. The actual gateway dispatch and parent session
 * are supplied by the caller. Classifier input and the legacy sticky flag never enter usage.
 */
export function projectRoutingUsageMetadata(
  response: Pick<AutoRoutingDecisionResponse, 'decision' | 'classifierResult'> | null
): DecisionRoutingUsage {
  const decision = response?.decision;
  const source = decision?.routing?.labelSource;
  const classification = response?.classifierResult?.classification;
  // Sticky labels describe the stored route; an unrelated/speculative classification cannot
  // supply this answer's attributes. The decision labels take precedence over the classifier.
  const attributes = source === 'sticky' ? null : classification;
  const task = decision ? decision.taskType : classification?.taskType;
  const subtask = decision ? decision.subtaskType : classification?.subtaskType;

  const routing = decision?.routing;
  const mode = routing?.mode;
  return DecisionRoutingUsageSchema.parse({
    fresh_pick_mode: mode?.effective ? ROUTING_MODE_CODES[mode.effective] : null,
    routing_mode_setting: mode?.configured ? ROUTING_MODE_CODES[mode.configured] : null,
    routing_mode_source: mode?.source ? ROUTING_MODE_SOURCE_CODES[mode.source] : null,
    routing_mode_override: mode?.override ? ROUTING_MODE_OVERRIDE_CODES[mode.override] : null,
    // Each fresh-pick member is read on its own; a missing model must not erase a valid variant.
    fresh_pick_model: routing?.freshPick?.model ?? null,
    fresh_pick_variant: routing?.freshPick?.variant ?? null,
    routing_candidates: toUsageCandidates(routing?.candidates),
    routing_candidate_count: routing?.candidateCount ?? null,
    task_type: task ? TASK_TYPE_CODES[task] : null,
    subtask_type: subtask ? SUBTASK_TYPE_CODES[subtask] : null,
    context_complexity: attributes ? CONTEXT_COMPLEXITY_CODES[attributes.contextComplexity] : null,
    reasoning_complexity: attributes
      ? REASONING_COMPLEXITY_CODES[attributes.reasoningComplexity]
      : null,
    risk_level: attributes ? RISK_LEVEL_CODES[attributes.riskLevel] : null,
    execution_mode: attributes ? EXECUTION_MODE_CODES[attributes.executionMode] : null,
    requires_tools: attributes?.requiresTools ?? null,
    classification_source: source ? LABEL_SOURCE_CODES[source] : null,
    model_switched: decision?.routing?.switched ?? null,
    switch_reason: decision?.switchReason ? SWITCH_REASON_CODES[decision.switchReason] : null,
    picked_model: decision?.model ?? null,
    picked_variant: decision?.variant ?? decision?.reasoningEffort ?? null,
    routing_table_version: decision?.tableVersion ?? null,
  });
}

/**
 * The decision-time fields of a custom pool's gateway pick, with its routing outcome. Not capped:
 * the direct gateway path stores the full record, and only the signed CLI record is trimmed.
 */
export function projectCustomRouterRoutingUsage(
  response: Pick<AutoRoutingDecisionResponse, 'decision' | 'classifierResult'>
): AnswerRoutingUsage | null {
  const { decision } = response;
  if (decision?.entry?.kind !== 'gateway') return null;
  return {
    ...projectRoutingUsageMetadata(response),
    routing_outcome: ROUTING_OUTCOME_CODES[decision.fallback ? 'fallback' : 'auto'],
  };
}
