import * as z from 'zod';
import { ReasoningComplexitySchema } from '../reasoning';
import {
  ClassifierContextComplexitySchema,
  ClassifierExecutionModeSchema,
  ClassifierRiskLevelSchema,
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
  SUBTYPES_BY_TASK_TYPE,
  type ClassifierSubtaskType,
} from '../taxonomy';

export const ClassifierOutputSchema = z
  .strictObject({
    taskType: ClassifierTaskTypeSchema,
    subtaskType: ClassifierSubtaskTypeSchema,
    contextComplexity: ClassifierContextComplexitySchema,
    reasoningComplexity: ReasoningComplexitySchema,
    riskLevel: ClassifierRiskLevelSchema,
    executionMode: ClassifierExecutionModeSchema,
    requiresTools: z.boolean(),
    confidence: z.number().min(0).max(1),
  })
  .superRefine((output, ctx) => {
    const allowedSubtypes = SUBTYPES_BY_TASK_TYPE[
      output.taskType
    ] as readonly ClassifierSubtaskType[];
    if (!allowedSubtypes.includes(output.subtaskType)) {
      ctx.addIssue({
        code: 'custom',
        path: ['subtaskType'],
        message: `Subtype ${output.subtaskType} does not belong to task type ${output.taskType}`,
      });
    }
  });
export type ClassifierOutput = z.infer<typeof ClassifierOutputSchema>;
