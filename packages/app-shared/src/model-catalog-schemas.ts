/**
 * Client-facing HTTP response shapes for the model catalog endpoints
 * (`/api/v1/models`, `/api/organizations/:id/models`, `/api/v1/transcription-models`).
 *
 * This is the single source of truth for the fields shared by the gateway server
 * (`@kilocode/web-shared`) and client apps. Server-only catalog fields belong in the
 * server schema, which extends {@link OpenRouterClientCatalogModelSchema}.
 *
 * The parser is intentionally lenient about off-contract values the catalog can carry:
 * the whole catalog is parsed as one document, so a single malformed field must not
 * reject every model in the response.
 */
import * as z from 'zod';

/** Client-facing pricing fields. US dollars per token, as decimal strings. */
export const OpenRouterCatalogPricingSchema = z.object({
  prompt: z.string().optional(),
  completion: z.string().optional(),
  input_cache_read: z.string().optional(),
  input_cache_write: z.string().optional(),
});

export const OpenRouterClientCatalogModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  preferredIndex: z.number().optional(),
  isFree: z.boolean().optional(),
  mayTrainOnYourPrompts: z.boolean().optional(),
  hasUserByokAvailable: z.boolean().optional(),
  context_length: z.number().nullable().optional(),
  pricing: OpenRouterCatalogPricingSchema.optional(),
  supported_parameters: z.array(z.string()).optional(),
  opencode: z
    .object({
      // Off-contract `variants` (including null) drops to undefined instead of rejecting the
      // catalog.
      variants: z.record(z.string(), z.unknown()).optional().catch(undefined),
      // Either field off the contract reads as absent instead of rejecting the catalog.
      reasoning_options: z
        .array(z.unknown())
        .optional()
        .or(z.unknown().transform(() => undefined)),
      ai_sdk_provider: z
        .string()
        .nullable()
        .optional()
        .or(z.unknown().transform(() => undefined)),
    })
    .optional(),
  architecture: z.object({ input_modalities: z.array(z.string()).optional() }).optional(),
  /**
   * The date this entry retires, as the note date (`yyyy-MM-dd`), set only while the note applies.
   * A value off the contract drops only the note, never the catalog body.
   */
  retires_on: z.string().optional().catch(undefined),
});

export const OpenRouterClientModelsResponseSchema = z.object({
  data: z.array(OpenRouterClientCatalogModelSchema),
});

/** Data-policy metadata shared by provider listings, snapshots, and the web UI. */
export const OpenRouterProviderDataPolicySchema = z.object({
  /** Stores prompts for feedback or training; governed by `data_collection`. */
  training: z.boolean().optional(),
  /**
   * Routinely stores prompts, including for compliance; governed by `zdr`. False still allows
   * retention for abuse prevention.
   */
  retainsPrompts: z.boolean().optional(),
  canPublish: z.boolean().optional(),
  termsOfServiceURL: z.string().optional(),
  privacyPolicyURL: z.string().optional(),
});

export const OpenRouterProviderIconSchema = z.object({
  url: z.string(),
  className: z.string().optional(),
});

/**
 * Canonical OpenRouter provider metadata contract. The public catalog response, the stored
 * snapshot provider, and the web UI provider type all derive from this schema, so metadata such
 * as `baseUrl`, `adapterName`, and `statusPageUrl` is never redeclared or dropped in transit.
 * Metadata fields are optional because provider listings and older snapshots omit them; the
 * provider identity fields are always present.
 */
export const OpenRouterProviderSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  slug: z.string(),
  baseUrl: z.string().optional(),
  dataPolicy: OpenRouterProviderDataPolicySchema.optional(),
  headquarters: z.string().optional(),
  datacenters: z.array(z.string()).optional(),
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
  icon: OpenRouterProviderIconSchema.optional(),
  ignoredProviderModels: z.array(z.string()).optional(),
});

export type OpenRouterCatalogPricing = z.infer<typeof OpenRouterCatalogPricingSchema>;
export type OpenRouterClientCatalogModel = z.infer<typeof OpenRouterClientCatalogModelSchema>;
export type OpenRouterClientModelsResponse = z.infer<typeof OpenRouterClientModelsResponseSchema>;
export type OpenRouterProviderDataPolicy = z.infer<typeof OpenRouterProviderDataPolicySchema>;
export type OpenRouterProviderIcon = z.infer<typeof OpenRouterProviderIconSchema>;
export type OpenRouterProvider = z.infer<typeof OpenRouterProviderSchema>;
