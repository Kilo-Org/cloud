import { describe, expect, it } from 'vitest';
import { classifierTaxonomy } from './classifier/taxonomy';
import {
  CLASSIFIER_SUBTYPES_BY_TASK_TYPE,
  CONTEXT_COMPLEXITY_IDS,
  EXECUTION_MODE_IDS,
  REASONING_COMPLEXITY_IDS,
  RISK_LEVEL_IDS,
} from './classifier/taxonomy-ids';
import {
  CLASSIFIER_SUBTASK_TYPES,
  CLASSIFIER_TASK_TYPES,
  CONTEXT_COMPLEXITY_VALUES,
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
  ContextComplexitySchema,
  EXECUTION_MODE_VALUES,
  ExecutionModeSchema,
  REASONING_COMPLEXITY_VALUES,
  RISK_LEVEL_VALUES,
  ReasoningComplexitySchema,
  RiskLevelSchema,
  SUBTYPES_BY_TASK_TYPE,
  TAXONOMY_ROUTE_KEYS,
  TaxonomyRouteKeySchema,
  taxonomyRouteKey,
} from './taxonomy';

describe('classifier taxonomy', () => {
  it('derives every task, subtype, and route list from canonical taxonomy data', () => {
    expect(CLASSIFIER_TASK_TYPES).toEqual(
      classifierTaxonomy.taskTypes.map(taskType => taskType.id)
    );
    expect(CLASSIFIER_SUBTASK_TYPES).toEqual(
      classifierTaxonomy.taskTypes.flatMap(taskType => taskType.subtypes.map(subtype => subtype.id))
    );
    expect(SUBTYPES_BY_TASK_TYPE).toEqual(
      Object.fromEntries(
        classifierTaxonomy.taskTypes.map(taskType => [
          taskType.id,
          taskType.subtypes.map(subtype => subtype.id),
        ])
      )
    );
    expect(TAXONOMY_ROUTE_KEYS).toEqual(
      classifierTaxonomy.taskTypes.flatMap(taskType =>
        taskType.subtypes.map(subtype => `${taskType.id}/${subtype.id}`)
      )
    );
    expect(CLASSIFIER_SUBTYPES_BY_TASK_TYPE).toEqual(
      Object.fromEntries(
        classifierTaxonomy.taskTypes.map(taskType => [
          taskType.id,
          taskType.subtypes.map(subtype => subtype.id),
        ])
      )
    );
    expect(ClassifierTaskTypeSchema.options).toEqual(
      classifierTaxonomy.taskTypes.map(taskType => taskType.id)
    );
    expect(ClassifierSubtaskTypeSchema.options).toEqual(
      classifierTaxonomy.taskTypes.flatMap(taskType => taskType.subtypes.map(subtype => subtype.id))
    );
    expect(TaxonomyRouteKeySchema.options).toEqual(
      classifierTaxonomy.taskTypes.flatMap(taskType =>
        taskType.subtypes.map(subtype => `${taskType.id}/${subtype.id}`)
      )
    );
  });

  it('derives every axis list and schema from canonical taxonomy data', () => {
    const { axes } = classifierTaxonomy;
    const contextValues = axes.contextComplexity.values.map(value => value.id);
    const reasoningValues = axes.reasoningComplexity.values.map(value => value.id);
    const riskValues = axes.riskLevel.values.map(value => value.id);
    const executionValues = axes.executionMode.values.map(value => value.id);

    expect(CONTEXT_COMPLEXITY_VALUES).toEqual(contextValues);
    expect(REASONING_COMPLEXITY_VALUES).toEqual(reasoningValues);
    expect(RISK_LEVEL_VALUES).toEqual(riskValues);
    expect(EXECUTION_MODE_VALUES).toEqual(executionValues);
    expect(CONTEXT_COMPLEXITY_IDS).toEqual(contextValues);
    expect(REASONING_COMPLEXITY_IDS).toEqual(reasoningValues);
    expect(RISK_LEVEL_IDS).toEqual(riskValues);
    expect(EXECUTION_MODE_IDS).toEqual(executionValues);
    expect(ContextComplexitySchema.options).toEqual(contextValues);
    expect(ReasoningComplexitySchema.options).toEqual(reasoningValues);
    expect(RiskLevelSchema.options).toEqual(riskValues);
    expect(ExecutionModeSchema.options).toEqual(executionValues);

    for (const value of contextValues) {
      expect(ContextComplexitySchema.safeParse(value).success).toBe(true);
    }
    for (const value of reasoningValues) {
      expect(ReasoningComplexitySchema.safeParse(value).success).toBe(true);
    }
    for (const value of riskValues) {
      expect(RiskLevelSchema.safeParse(value).success).toBe(true);
    }
    for (const value of executionValues) {
      expect(ExecutionModeSchema.safeParse(value).success).toBe(true);
    }
    expect(ExecutionModeSchema.safeParse('not_a_mode').success).toBe(false);
  });

  it('builds a valid route key for every pair in the mapping', () => {
    for (const taskType of CLASSIFIER_TASK_TYPES) {
      for (const subtaskType of SUBTYPES_BY_TASK_TYPE[taskType]) {
        expect(
          TaxonomyRouteKeySchema.safeParse(taxonomyRouteKey({ taskType, subtaskType })).success
        ).toBe(true);
      }
    }
  });

  it('rejects a subtask from another task type', () => {
    expect(TaxonomyRouteKeySchema.safeParse('debugging/code_generation').success).toBe(false);
  });
});

// Never called: this only has to typecheck. A subtask may only pair with the
// task type that owns it in SUBTYPES_BY_TASK_TYPE.
function compileOnlyRejectsCrossPairs() {
  // @ts-expect-error code_generation belongs to implementation, not debugging
  taxonomyRouteKey({ taskType: 'debugging', subtaskType: 'code_generation' });
}
void compileOnlyRejectsCrossPairs;
