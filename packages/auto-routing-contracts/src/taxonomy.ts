import * as z from 'zod';
import {
  CLASSIFIER_SUBTYPES_BY_TASK_TYPE,
  CONTEXT_COMPLEXITY_IDS,
  EXECUTION_MODE_IDS,
  REASONING_COMPLEXITY_IDS,
  RISK_LEVEL_IDS,
} from './classifier/taxonomy-ids';

/**
 * The classifier's task-to-subtype relation. Every other taxonomy list in this
 * module — the flat task and subtype lists, the route keys, and the helper
 * below — is derived from this lightweight identifier table, so a new or
 * removed pair cannot drift from the keys the routing table stores. The prose
 * taxonomy behind `/classifier` is validated against these identifiers by
 * `taxonomy.test.ts`.
 */
export const SUBTYPES_BY_TASK_TYPE = CLASSIFIER_SUBTYPES_BY_TASK_TYPE;

export type ClassifierTaskType = keyof typeof SUBTYPES_BY_TASK_TYPE;
export type ClassifierSubtaskType = (typeof SUBTYPES_BY_TASK_TYPE)[ClassifierTaskType][number];
export type SubtypesOfTaskType<T extends ClassifierTaskType> =
  (typeof SUBTYPES_BY_TASK_TYPE)[T][number];

export const CLASSIFIER_TASK_TYPES: readonly ClassifierTaskType[] = Object.keys(
  SUBTYPES_BY_TASK_TYPE
) as ClassifierTaskType[];

export const CLASSIFIER_SUBTASK_TYPES: readonly ClassifierSubtaskType[] =
  CLASSIFIER_TASK_TYPES.flatMap(taskType => [...SUBTYPES_BY_TASK_TYPE[taskType]]);

type TaxonomyRouteKeysByTaskType = {
  [T in ClassifierTaskType]: `${T}/${SubtypesOfTaskType<T>}`;
};

export type TaxonomyRouteKey = TaxonomyRouteKeysByTaskType[ClassifierTaskType];

export const TAXONOMY_ROUTE_KEYS: readonly TaxonomyRouteKey[] = CLASSIFIER_TASK_TYPES.flatMap(
  taskType =>
    SUBTYPES_BY_TASK_TYPE[taskType].map(subtype => `${taskType}/${subtype}` as TaxonomyRouteKey)
);

export const ClassifierTaskTypeSchema = z.enum(CLASSIFIER_TASK_TYPES);

export const ClassifierSubtaskTypeSchema = z.enum(CLASSIFIER_SUBTASK_TYPES);

export const TaxonomyRouteKeySchema = z.enum(TAXONOMY_ROUTE_KEYS);

export type ContextComplexity = (typeof CONTEXT_COMPLEXITY_IDS)[number];
export type ReasoningComplexity = (typeof REASONING_COMPLEXITY_IDS)[number];
export type RiskLevel = (typeof RISK_LEVEL_IDS)[number];
export type ExecutionMode = (typeof EXECUTION_MODE_IDS)[number];

export const CONTEXT_COMPLEXITY_VALUES: readonly ContextComplexity[] = CONTEXT_COMPLEXITY_IDS;
export const REASONING_COMPLEXITY_VALUES: readonly ReasoningComplexity[] = REASONING_COMPLEXITY_IDS;
export const RISK_LEVEL_VALUES: readonly RiskLevel[] = RISK_LEVEL_IDS;
export const EXECUTION_MODE_VALUES: readonly ExecutionMode[] = EXECUTION_MODE_IDS;

export const ContextComplexitySchema = z.enum(CONTEXT_COMPLEXITY_VALUES);
export const ReasoningComplexitySchema = z.enum(REASONING_COMPLEXITY_VALUES);
export const RiskLevelSchema = z.enum(RISK_LEVEL_VALUES);
export const ExecutionModeSchema = z.enum(EXECUTION_MODE_VALUES);

/**
 * The route key for a classifier pair. Only subtasks that belong to the given
 * task type typecheck; the interpolation cannot be checked by the compiler
 * because it is a template over a generic parameter.
 */
export function taxonomyRouteKey<T extends ClassifierTaskType>(params: {
  taskType: T;
  subtaskType: SubtypesOfTaskType<T>;
}): TaxonomyRouteKey {
  return `${params.taskType}/${params.subtaskType}` as TaxonomyRouteKey;
}
