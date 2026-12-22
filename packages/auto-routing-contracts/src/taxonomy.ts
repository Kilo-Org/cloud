import * as z from 'zod';
import { classifierTaxonomy } from './classifier/taxonomy';

type TaxonomyTaskEntry = (typeof classifierTaxonomy.taskTypes)[number];
type TaxonomyTaskTypeId = TaxonomyTaskEntry['id'];
type SubtaskIdsOfTask<T extends TaxonomyTaskTypeId> = Extract<
  TaxonomyTaskEntry,
  { id: T }
>['subtypes'][number]['id'];

/**
 * The classifier's task-to-subtype relation, derived from the canonical
 * classifier taxonomy. Every other taxonomy list in this module — the flat
 * task and subtype lists, the route keys, and the helper below — is derived
 * from the canonical data, so a new or removed pair cannot drift from the
 * keys the routing table stores or the prompt criteria.
 */
export const SUBTYPES_BY_TASK_TYPE = Object.fromEntries(
  classifierTaxonomy.taskTypes.map(taskType => [
    taskType.id,
    taskType.subtypes.map(subtype => subtype.id),
  ])
) as unknown as {
  readonly [T in TaxonomyTaskTypeId]: readonly SubtaskIdsOfTask<T>[];
};

export type ClassifierTaskType = TaxonomyTaskTypeId;
export type ClassifierSubtaskType = SubtaskIdsOfTask<ClassifierTaskType>;
export type SubtypesOfTaskType<T extends ClassifierTaskType> = SubtaskIdsOfTask<T>;

export const CLASSIFIER_TASK_TYPES: readonly ClassifierTaskType[] =
  classifierTaxonomy.taskTypes.map(taskType => taskType.id);

export const CLASSIFIER_SUBTASK_TYPES: readonly ClassifierSubtaskType[] =
  classifierTaxonomy.taskTypes.flatMap(taskType => taskType.subtypes.map(subtype => subtype.id));

type TaxonomyRouteKeysByTaskType = {
  [T in ClassifierTaskType]: `${T}/${SubtypesOfTaskType<T>}`;
};

export type TaxonomyRouteKey = TaxonomyRouteKeysByTaskType[ClassifierTaskType];

export const TAXONOMY_ROUTE_KEYS: readonly TaxonomyRouteKey[] =
  classifierTaxonomy.taskTypes.flatMap(taskType =>
    taskType.subtypes.map(subtype => `${taskType.id}/${subtype.id}` as TaxonomyRouteKey)
  );

export const ClassifierTaskTypeSchema = z.enum(CLASSIFIER_TASK_TYPES);

export const ClassifierSubtaskTypeSchema = z.enum(CLASSIFIER_SUBTASK_TYPES);

export const TaxonomyRouteKeySchema = z.enum(TAXONOMY_ROUTE_KEYS);

type AxisValueIds<K extends keyof typeof classifierTaxonomy.axes> =
  (typeof classifierTaxonomy.axes)[K]['values'][number]['id'];

export type ContextComplexity = AxisValueIds<'contextComplexity'>;
export type ReasoningComplexity = AxisValueIds<'reasoningComplexity'>;
export type RiskLevel = AxisValueIds<'riskLevel'>;
export type ExecutionMode = AxisValueIds<'executionMode'>;

export const CONTEXT_COMPLEXITY_VALUES: readonly ContextComplexity[] =
  classifierTaxonomy.axes.contextComplexity.values.map(value => value.id);
export const REASONING_COMPLEXITY_VALUES: readonly ReasoningComplexity[] =
  classifierTaxonomy.axes.reasoningComplexity.values.map(value => value.id);
export const RISK_LEVEL_VALUES: readonly RiskLevel[] = classifierTaxonomy.axes.riskLevel.values.map(
  value => value.id
);
export const EXECUTION_MODE_VALUES: readonly ExecutionMode[] =
  classifierTaxonomy.axes.executionMode.values.map(value => value.id);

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
