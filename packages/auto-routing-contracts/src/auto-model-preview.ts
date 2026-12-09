import * as z from 'zod';
import { AutoRouterSchema } from './router';

export const AutoModelPreviewProfileSchema = AutoRouterSchema;
export type AutoModelPreviewProfile = z.infer<typeof AutoModelPreviewProfileSchema>;

export const AutoModelPreviewRiskLevelSchema = z.enum(['low', 'medium', 'high']);
export type AutoModelPreviewRiskLevel = z.infer<typeof AutoModelPreviewRiskLevelSchema>;

export const AutoModelPreviewTaskFitSchema = z.enum(['low', 'medium', 'high', 'very_high']);
export type AutoModelPreviewTaskFit = z.infer<typeof AutoModelPreviewTaskFitSchema>;

export const AutoModelPreviewCurrentModelSchema = z.object({
  providerID: z.string().trim().min(1).optional(),
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
});
export type AutoModelPreviewCurrentModel = z.infer<typeof AutoModelPreviewCurrentModelSchema>;

export const AutoModelPreviewInputSchema = z.object({
  prompt: z.string().trim().min(1, 'Prompt is required to preview Auto Model selection'),
  agent: z.string().trim().min(1).optional(),
  currentModel: AutoModelPreviewCurrentModelSchema.optional(),
  profile: AutoModelPreviewProfileSchema.optional(),
});
export type AutoModelPreviewInput = z.infer<typeof AutoModelPreviewInputSchema>;

export const AutoModelPreviewRiskSchema = z.object({
  level: AutoModelPreviewRiskLevelSchema,
  detail: z.string().optional(),
});
export type AutoModelPreviewRisk = z.infer<typeof AutoModelPreviewRiskSchema>;

export const AutoModelPreviewAttributesSchema = z.object({
  contextComplexity: z.string().nullable(),
  reasoningComplexity: z.string().nullable(),
  risk: AutoModelPreviewRiskSchema.nullable(),
  executionMode: z.string().nullable(),
  toolsRequired: z.boolean().nullable(),
});
export type AutoModelPreviewAttributes = z.infer<typeof AutoModelPreviewAttributesSchema>;

export const AutoModelPreviewCandidateSchema = z.object({
  modelID: z.string(),
  modelName: z.string(),
  estimatedCostUsd: z.number().finite().nullable(),
  taskFit: AutoModelPreviewTaskFitSchema,
  predicted: z.boolean(),
  current: z.boolean().optional(),
});
export type AutoModelPreviewCandidate = z.infer<typeof AutoModelPreviewCandidateSchema>;

export const AutoModelPreviewRecommendationSchema = z.object({
  suggestedProfile: AutoModelPreviewProfileSchema,
  reason: z.string(),
});
export type AutoModelPreviewRecommendation = z.infer<typeof AutoModelPreviewRecommendationSchema>;

export const AutoModelPreviewSelectionSchema = z.object({
  modelID: z.string(),
  modelName: z.string(),
  rationale: z.string().nullable().optional(),
});
export type AutoModelPreviewSelection = z.infer<typeof AutoModelPreviewSelectionSchema>;

export const AutoModelPreviewResultSchema = z.object({
  profile: AutoModelPreviewProfileSchema,
  task: z.object({
    category: z.string(),
    summary: z.string(),
  }),
  attributes: AutoModelPreviewAttributesSchema,
  selection: AutoModelPreviewSelectionSchema.nullable(),
  candidates: z.array(AutoModelPreviewCandidateSchema),
  recommendation: AutoModelPreviewRecommendationSchema.nullable(),
  illustrative: z.boolean(),
});
export type AutoModelPreviewResult = z.infer<typeof AutoModelPreviewResultSchema>;
