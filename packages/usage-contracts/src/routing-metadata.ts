import type {
  ClassifierSubtaskType,
  ClassifierTaskType,
  ContextComplexity,
  ExecutionMode,
  ReasoningComplexity,
  RiskLevel,
} from '@kilocode/auto-routing-contracts';
import { z } from 'zod';

// Persisted codes: append values; never renumber or reuse a retired code.
export const TASK_TYPE_CODES = {
  implementation: 1,
  debugging: 2,
  refactoring: 3,
  planning_design: 4,
  investigation: 5,
  agentic_execution: 6,
} as const satisfies Record<ClassifierTaskType, number>;

export const SUBTASK_TYPE_CODES = {
  feature_development: 1,
  code_generation: 2,
  test_creation: 3,
  bug_fixing: 4,
  test_repair: 5,
  root_cause_analysis: 6,
  code_cleanup: 7,
  architecture_improvement: 8,
  migration: 9,
  architecture_design: 10,
  technical_planning: 11,
  system_design: 12,
  repo_exploration: 13,
  codebase_understanding: 14,
  external_research: 15,
  tool_usage: 16,
  terminal_operations: 17,
  multi_step_execution: 18,
} as const satisfies Record<ClassifierSubtaskType, number>;

export type TaskTypeLabel = keyof typeof TASK_TYPE_CODES;
export type SubtaskTypeLabel = keyof typeof SUBTASK_TYPE_CODES;

/** The labels of a code map in code order, typed for `z.enum`. */
function codeLabels<Label extends string>(codes: Readonly<Record<Label, number>>): Label[] {
  return Object.entries<number>(codes)
    .sort(([, a], [, b]) => a - b)
    .map(([label]) => label as Label);
}

export const TASK_TYPE_LABELS: readonly TaskTypeLabel[] = codeLabels(TASK_TYPE_CODES);
export const SUBTASK_TYPE_LABELS: readonly SubtaskTypeLabel[] = codeLabels(SUBTASK_TYPE_CODES);

export const CONTEXT_COMPLEXITY_CODES = { small: 1, medium: 2, large: 3 } as const satisfies Record<
  ContextComplexity,
  number
>;

export const REASONING_COMPLEXITY_CODES = { low: 1, medium: 2, high: 3 } as const satisfies Record<
  ReasoningComplexity,
  number
>;

export const RISK_LEVEL_CODES = { low: 1, medium: 2, high: 3 } as const satisfies Record<
  RiskLevel,
  number
>;

export const EXECUTION_MODE_CODES = {
  answer_only: 1,
  code_change: 2,
  command_execution: 3,
  multi_step_project: 4,
} as const satisfies Record<ExecutionMode, number>;

export const ROUTING_OUTCOME_CODES = { auto: 1, fallback: 2, unavailable: 3 } as const;

export const CLASSIFICATION_SOURCE_CODES = { fresh: 1, cache: 2, sticky: 3 } as const;

export const SWITCH_REASON_CODES = { threshold: 1, cost: 2, capability: 3 } as const;

export const ROUTING_MODE_CODES = { cost_per_accuracy: 1, best_accuracy: 2, cheapest: 3 } as const;
export const ROUTING_MODE_SOURCE_CODES = { org: 1, user: 2, default: 3 } as const;
export const ROUTING_MODE_OVERRIDE_CODES = {
  low_confidence: 1,
  no_candidate_meets_threshold: 2,
} as const;

// Storage/wire bounds are also checked against T1's real reporting constants by mapper fixtures.
export const ROUTING_CANDIDATES_MAX_LENGTH = 10;
export const ROUTING_CANDIDATE_MODEL_MAX_LENGTH = 512;
export const ROUTING_CANDIDATE_VARIANT_MAX_LENGTH = 128;
export const ROUTING_CANDIDATE_COUNT_MIN = 0;
export const ROUTING_CANDIDATE_COUNT_MAX = 2147483647;
export const ROUTING_CANDIDATE_ACCURACY_MIN = 0;
export const ROUTING_CANDIDATE_ACCURACY_MAX = 1;

const reportModel = z
  .string()
  .min(1)
  .max(ROUTING_CANDIDATE_MODEL_MAX_LENGTH)
  .refine(value => value.isWellFormed() && !value.includes('\0'));
const reportVariant = z
  .string()
  .min(1)
  .max(ROUTING_CANDIDATE_VARIANT_MAX_LENGTH)
  .refine(value => value.isWellFormed() && !value.includes('\0'));

const candidateCostUsd = z.number().nonnegative().refine(Number.isFinite, 'Expected a finite cost');

export const RoutingCandidateSchema = z.object({
  model: reportModel,
  variant: reportVariant.nullable().default(null),
  accuracy: z.number().min(ROUTING_CANDIDATE_ACCURACY_MIN).max(ROUTING_CANDIDATE_ACCURACY_MAX),
  avgCostUsd: candidateCostUsd,
  estimatedRequestCostUsd: candidateCostUsd.nullable().default(null),
});
export type RoutingCandidate = z.infer<typeof RoutingCandidateSchema>;

export const RoutingCandidateListSchema = z
  .array(RoutingCandidateSchema)
  .max(ROUTING_CANDIDATES_MAX_LENGTH);

// Reject an untrustworthy optional list as unknown, never by discarding the usage record.
export const RoutingCandidatesSchema = RoutingCandidateListSchema.nullable()
  .default(null)
  .catch(null);

// Optional analytics codes must not reject a billing record during a rolling deploy.
// Output types still contain only known codes or null; malformed/future values become unknown.
export const RoutingUsageMetadataSchema = z.object({
  fresh_pick_mode: z
    .union(Object.values(ROUTING_MODE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  routing_mode_setting: z
    .union(Object.values(ROUTING_MODE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  routing_mode_source: z
    .union(Object.values(ROUTING_MODE_SOURCE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  routing_mode_override: z
    .union(Object.values(ROUTING_MODE_OVERRIDE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  fresh_pick_model: reportModel.nullable().default(null).catch(null),
  fresh_pick_variant: reportVariant.nullable().default(null).catch(null),
  routing_candidates: RoutingCandidatesSchema,
  routing_candidate_count: z
    .number()
    .int()
    .min(ROUTING_CANDIDATE_COUNT_MIN)
    .max(ROUTING_CANDIDATE_COUNT_MAX)
    .nullable()
    .default(null)
    .catch(null),
  task_type: z
    .union(Object.values(TASK_TYPE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  subtask_type: z
    .union(Object.values(SUBTASK_TYPE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  context_complexity: z
    .union(Object.values(CONTEXT_COMPLEXITY_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  reasoning_complexity: z
    .union(Object.values(REASONING_COMPLEXITY_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  risk_level: z
    .union(Object.values(RISK_LEVEL_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  execution_mode: z
    .union(Object.values(EXECUTION_MODE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  routing_outcome: z
    .union(Object.values(ROUTING_OUTCOME_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  classification_source: z
    .union(Object.values(CLASSIFICATION_SOURCE_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  switch_reason: z
    .union(Object.values(SWITCH_REASON_CODES).map(code => z.literal(code)))
    .nullable()
    .default(null)
    .catch(null),
  model_switched: z.boolean().nullable().default(null).catch(null),
  requires_tools: z.boolean().nullable().default(null).catch(null),
  picked_model: z.string().nullable().default(null).catch(null),
  picked_variant: z.string().nullable().default(null).catch(null),
  routing_table_version: z.string().nullable().default(null).catch(null),
  parent_session_id: z.string().nullable().default(null).catch(null),
});

export type RoutingUsageMetadata = z.infer<typeof RoutingUsageMetadataSchema>;

export const AnswerRoutingUsageSchema = RoutingUsageMetadataSchema.omit({
  parent_session_id: true,
});
export type AnswerRoutingUsage = z.infer<typeof AnswerRoutingUsageSchema>;
export const DecisionRoutingUsageSchema = AnswerRoutingUsageSchema.omit({ routing_outcome: true });
export type DecisionRoutingUsage = z.infer<typeof DecisionRoutingUsageSchema>;
