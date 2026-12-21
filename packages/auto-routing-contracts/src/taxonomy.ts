import * as z from 'zod';
import { classifierTaxonomy } from './classifier/taxonomy-data';

/**
 * The classifier's canonical task-to-subtype relation and axis vocabulary come
 * from the single taxonomy data module used to build the classifier prompt.
 * Every other taxonomy list in this module — the flat task and subtype lists,
 * the route keys, the axis value lists, and the helper below — is derived from
 * it, so a new or removed pair cannot drift from the keys the routing table
 * stores or the values the validation schemas accept.
 */
type TaskTypeEntry = (typeof classifierTaxonomy.taskTypes)[number];

export type ClassifierTaskType = TaskTypeEntry['id'];
export type ClassifierSubtaskType = TaskTypeEntry['subtypes'][number]['id'];
export type SubtypesOfTaskType<T extends ClassifierTaskType> = Extract<
  TaskTypeEntry,
  { id: T }
>['subtypes'][number]['id'];

type SubtypeIdsByTaskType = {
  readonly [T in ClassifierTaskType]: ReadonlyArray<SubtypesOfTaskType<T>>;
};

export const SUBTYPES_BY_TASK_TYPE = Object.fromEntries(
  classifierTaxonomy.taskTypes.map(
    taskType => [taskType.id, taskType.subtypes.map(subtype => subtype.id)] as const
  )
) as unknown as SubtypeIdsByTaskType;

export const CLASSIFIER_TASK_TYPES: readonly ClassifierTaskType[] =
  classifierTaxonomy.taskTypes.map(taskType => taskType.id);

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

export const CLASSIFIER_AXIS_VALUES = {
  contextComplexity: classifierTaxonomy.axes.contextComplexity.values.map(value => value.id),
  reasoningComplexity: classifierTaxonomy.axes.reasoningComplexity.values.map(value => value.id),
  riskLevel: classifierTaxonomy.axes.riskLevel.values.map(value => value.id),
  executionMode: classifierTaxonomy.axes.executionMode.values.map(value => value.id),
  requiresTools: classifierTaxonomy.axes.requiresTools.values.map(value => value.id),
} as const satisfies Record<keyof typeof classifierTaxonomy.axes, readonly string[]>;

export type ClassifierContextComplexity =
  (typeof classifierTaxonomy.axes.contextComplexity.values)[number]['id'];
export type ClassifierReasoningComplexity =
  (typeof classifierTaxonomy.axes.reasoningComplexity.values)[number]['id'];
export type ClassifierRiskLevel = (typeof classifierTaxonomy.axes.riskLevel.values)[number]['id'];
export type ClassifierExecutionMode =
  (typeof classifierTaxonomy.axes.executionMode.values)[number]['id'];

export const ClassifierTaskTypeSchema = z.enum(CLASSIFIER_TASK_TYPES);

export const ClassifierSubtaskTypeSchema = z.enum(CLASSIFIER_SUBTASK_TYPES);

export const TaxonomyRouteKeySchema = z.enum(TAXONOMY_ROUTE_KEYS);

export const ClassifierContextComplexitySchema = z.enum(CLASSIFIER_AXIS_VALUES.contextComplexity);

export const ClassifierRiskLevelSchema = z.enum(CLASSIFIER_AXIS_VALUES.riskLevel);

export const ClassifierExecutionModeSchema = z.enum(CLASSIFIER_AXIS_VALUES.executionMode);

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
