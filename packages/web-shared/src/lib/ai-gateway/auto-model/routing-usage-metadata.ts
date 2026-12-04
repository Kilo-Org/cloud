import type { AutoRoutingDecisionResponse } from '@kilocode/auto-routing-contracts';
import {
  CLASSIFICATION_SOURCE_CODES,
  CONTEXT_COMPLEXITY_CODES,
  EXECUTION_MODE_CODES,
  REASONING_COMPLEXITY_CODES,
  RISK_LEVEL_CODES,
  ROUTING_CANDIDATES_MAX_LENGTH,
  ROUTING_MODE_CODES,
  ROUTING_MODE_SOURCE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  RoutingCandidateSchema,
  RoutingUsageMetadataSchema,
  SUBTASK_TYPE_CODES,
  SWITCH_REASON_CODES,
  TASK_TYPE_CODES,
  type RoutingCandidate,
  type RoutingUsageMetadata,
} from '@kilocode/usage-contracts';

type DecisionUsageMetadata = Omit<RoutingUsageMetadata, 'routing_outcome' | 'parent_session_id'>;

const DecisionUsageMetadataSchema = RoutingUsageMetadataSchema.omit({
  routing_outcome: true,
  parent_session_id: true,
});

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
 * Project an already parsed Efficient/Frontier response onto reportable usage fields only.
 * T3 supplies the gateway dispatch outcome and parent identity separately. In particular,
 * neither the classifier's normalized input nor the decision's legacy sticky flag is copied.
 */
export function toRoutingUsageMetadata(
  autoModelId: string,
  response: AutoRoutingDecisionResponse | null
): DecisionUsageMetadata {
  const empty = DecisionUsageMetadataSchema.parse({});
  if (autoModelId !== 'kilo-auto/efficient' && autoModelId !== 'kilo-auto/frontier') return empty;

  const decision = response?.decision;
  // A custom-pool response must not acquire platform reporting even if its caller mislabels it.
  if (decision?.entry) return empty;
  const source = decision?.routing?.labelSource;
  const classification = response?.classifierResult?.classification;
  // Sticky labels describe the stored route; an unrelated/speculative classification cannot
  // supply this answer's attributes. The decision labels take precedence over the classifier.
  const attributes = source === 'sticky' ? null : classification;
  const task = decision ? decision.taskType : classification?.taskType;
  const subtask = decision ? decision.subtaskType : classification?.subtaskType;

  const routing = decision?.routing;
  const mode = routing?.mode;
  return DecisionUsageMetadataSchema.parse({
    fresh_pick_mode: mode?.effective ? ROUTING_MODE_CODES[mode.effective] : null,
    routing_mode_setting: mode?.configured ? ROUTING_MODE_CODES[mode.configured] : null,
    routing_mode_source: mode?.source ? ROUTING_MODE_SOURCE_CODES[mode.source] : null,
    routing_mode_override: mode?.override ? ROUTING_MODE_OVERRIDE_CODES[mode.override] : null,
    // T1 recovers these members independently; a missing model must not erase a valid variant.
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
