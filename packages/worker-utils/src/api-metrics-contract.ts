import { z } from 'zod';

/** The single ingestion route shared by the o11y receiver and the gateway sender. */
export const API_METRICS_INGEST_PATH = '/ingest/api-metrics';

export const ProviderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'contains characters that are not allowed in a provider name');

export const ApiMetricsParamsSchema = z.object({
  kiloUserId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  isAnonymous: z.boolean(),
  isStreaming: z.boolean(),
  userByok: z.boolean(),
  mode: z.string().min(1).optional(),
  provider: ProviderNameSchema,
  inferenceProvider: z.string().optional().default(''),
  requestedModel: z.string().min(1),
  resolvedModel: z.string().min(1),
  toolsAvailable: z.array(z.string().min(1)),
  toolsUsed: z.array(z.string().min(1)),
  ttfbMs: z.number().int().nonnegative(),
  completeRequestMs: z.number().int().nonnegative(),
  statusCode: z.number().int().min(100).max(599),
  tokens: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      cacheWriteTokens: z.number().int().nonnegative().optional(),
      cacheHitTokens: z.number().int().nonnegative().optional(),
      totalTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

export type ApiMetricsParams = z.output<typeof ApiMetricsParamsSchema>;
export type ApiMetricsParamsInput = z.input<typeof ApiMetricsParamsSchema>;
export type ApiMetricsTokens = NonNullable<ApiMetricsParams['tokens']>;
