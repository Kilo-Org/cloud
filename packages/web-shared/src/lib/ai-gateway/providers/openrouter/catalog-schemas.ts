/**
 * HTTP response shapes for the OpenRouter `/api/v1/models` and `/providers` endpoints.
 */
import * as z from 'zod';
import {
  OpenRouterCatalogPricingSchema,
  OpenRouterClientCatalogModelSchema,
} from '@kilocode/app-shared/model-variants';
import {
  CatalogProviderDataPolicy,
  EnkryptPublishedBenchmarkSchema,
  NormalizedProvider,
  OpenCodeSettingsSchema,
  OpenRouterProvider as CanonicalOpenRouterProvider,
} from '@kilocode/db/schema-types';

const OpenRouterProviderSchema = CanonicalOpenRouterProvider.extend({
  baseUrl: z.string().optional(),
  /**
   * Upstream optional fields; the canonical schema requires them on stored snapshots. Keeps the
   * public OpenRouter names, where `true` is a risk. Code uses `noTraining` and `zdr` instead.
   */
  dataPolicy: CatalogProviderDataPolicy.partial().optional(),
  hasChatCompletions: z.boolean().optional(),
  hasCompletions: z.boolean().optional(),
  isAbortable: z.boolean().optional(),
  moderationRequired: z.boolean().optional(),
  editors: z.array(z.string()).optional(),
  owners: z.array(z.string()).optional(),
  adapterName: z.string().optional(),
  isMultipartSupported: z.boolean().optional(),
  statusPageUrl: z.string().nullable().optional(),
  byokEnabled: z.boolean().optional(),
  byokOnly: NormalizedProvider.shape.byokOnly,
  ignoredProviderModels: z.array(z.string()).optional(),
});

export const OpenRouterProvidersResponseSchema = z.object({
  data: z.array(OpenRouterProviderSchema),
});

const OpenRouterModelPricingSchema = OpenRouterCatalogPricingSchema.extend({
  prompt: z.string(),
  completion: z.string(),
  image: z.string().optional(),
  request: z.string().optional(),
  web_search: z.string().optional(),
  internal_reasoning: z.string().optional(),
  discount: z.number().optional(),
});

const OpenRouterModelSchema = OpenRouterClientCatalogModelSchema.extend({
  // kilocode additions:
  /** A custom LLM (`custom_llm2`) configured by a Kilo admin. */
  isCustomLlm: z.boolean().optional(),
  autoRouting: z
    .object({
      models: z.array(z.string()),
    })
    .optional(),
  terminalBench: z
    .object({
      overallScore: z.number(),
      avgAttemptCostUsd: z.number(),
    })
    .optional(),
  enkrypt: EnkryptPublishedBenchmarkSchema.optional(),
  opencode: OpenCodeSettingsSchema.optional(),
  inference_provider_ids: z.array(z.string()).optional(),

  // Server-required fields (the client schema leaves these optional):
  created: z.number(),
  // Strict server-side validation: malformed values reject the catalogue (the client schema drops them).
  retires_on: z.string().optional(),
  description: z.string(),
  architecture: z.object({
    modality: z.string().nullable().optional(),
    input_modalities: z.array(z.string()),
    output_modalities: z.array(z.string()),
    tokenizer: z.string(),
  }),
  top_provider: z.object({
    is_moderated: z.boolean(),
    context_length: z.number().nullable().optional(),
    max_completion_tokens: z.number().nullable().optional(),
  }),
  pricing: OpenRouterModelPricingSchema,
  context_length: z.number(),
  per_request_limits: z.record(z.string(), z.unknown()).nullable().optional(),
  expiration_date: z.string().nullable().optional(), // format: yyyy-MM-dd
});

export const OpenRouterModelsResponseSchema = z.object({
  data: z.array(OpenRouterModelSchema),
});

export type OpenRouterProvider = z.infer<typeof OpenRouterProviderSchema>;
export type OpenRouterProvidersResponse = z.infer<typeof OpenRouterProvidersResponseSchema>;
export type OpenRouterCatalogModel = z.infer<typeof OpenRouterModelSchema>;
export type OpenRouterModelsResponse = z.infer<typeof OpenRouterModelsResponseSchema>;
