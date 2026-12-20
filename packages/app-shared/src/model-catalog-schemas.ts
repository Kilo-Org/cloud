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

export type OpenRouterCatalogPricing = z.infer<typeof OpenRouterCatalogPricingSchema>;
export type OpenRouterClientCatalogModel = z.infer<typeof OpenRouterClientCatalogModelSchema>;
export type OpenRouterClientModelsResponse = z.infer<typeof OpenRouterClientModelsResponseSchema>;
