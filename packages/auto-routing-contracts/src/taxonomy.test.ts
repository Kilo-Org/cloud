import { describe, expect, it } from 'vitest';
import { classifierTaxonomy } from './classifier/taxonomy-data';
import {
  CLASSIFIER_AXIS_VALUES,
  CLASSIFIER_TASK_TYPES,
  SUBTYPES_BY_TASK_TYPE,
  TaxonomyRouteKeySchema,
  taxonomyRouteKey,
} from './taxonomy';

describe('classifier taxonomy', () => {
  it('derives task, subtype, and axis value lists from the canonical taxonomy data', () => {
    expect(CLASSIFIER_TASK_TYPES).toEqual(classifierTaxonomy.taskTypes.map(task => task.id));
    expect(SUBTYPES_BY_TASK_TYPE).toEqual(
      Object.fromEntries(
        classifierTaxonomy.taskTypes.map(
          task => [task.id, task.subtypes.map(sub => sub.id)] as const
        )
      )
    );
    expect(CLASSIFIER_AXIS_VALUES).toEqual(
      Object.fromEntries(
        Object.entries(classifierTaxonomy.axes).map(
          ([axis, spec]) => [axis, spec.values.map(value => value.id)] as const
        )
      )
    );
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
