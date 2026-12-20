import { z } from 'zod';

export const API_METRICS_INGEST_PATH = '/ingest/api-metrics';

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PROVIDER_NAME_MAX_LENGTH = 64;

/**
 * A provider id in the canonical form the gateway uses: lowercase alphanumerics
 * separated by `.`, `_` or `-`, with a bounded length.
 */
export const ProviderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(PROVIDER_NAME_MAX_LENGTH)
  .regex(PROVIDER_NAME_PATTERN, 'contains characters that are not allowed in a provider name');

export const ApiMetricsTokensSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  cacheHitTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});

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
  tokens: ApiMetricsTokensSchema.optional(),
});

export type ApiMetricsTokens = z.infer<typeof ApiMetricsTokensSchema>;
export type ApiMetricsParams = z.infer<typeof ApiMetricsParamsSchema>;
export type ApiMetricsParamsInput = z.input<typeof ApiMetricsParamsSchema>;
