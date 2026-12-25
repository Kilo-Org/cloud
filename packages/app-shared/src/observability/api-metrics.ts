import { z } from 'zod';

import { INFERENCE_PROVIDER_NAMES } from '../inference-provider-names';

export const API_METRICS_INGEST_PATH = '/ingest/api-metrics';

const PROVIDER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const PROVIDER_NAME_MAX_LENGTH = 64;

/** Maps lowercase provider display names (e.g. `amazon bedrock`) to canonical keys. */
const PROVIDER_KEY_BY_DISPLAY_NAME = new Map(
  Object.entries(INFERENCE_PROVIDER_NAMES).map(([key, name]) => [name.toLowerCase(), key])
);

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

/**
 * Best-effort upstream inference provider label. Missing values default to an
 * empty string, known display names (e.g. `Amazon Bedrock`) map to their
 * canonical provider key, other values have whitespace collapsed into the
 * canonical provider form, and malformed or oversized values collapse to an
 * empty string instead of dropping the whole metric or emitting an unbounded
 * telemetry dimension.
 */
export const InferenceProviderSchema = z
  .string()
  .optional()
  .default('')
  .transform(value => {
    const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
    const canonical = PROVIDER_KEY_BY_DISPLAY_NAME.get(normalized) ?? normalized.replace(/ /g, '-');
    return canonical.length > 0 &&
      canonical.length <= PROVIDER_NAME_MAX_LENGTH &&
      PROVIDER_NAME_PATTERN.test(canonical)
      ? canonical
      : '';
  });

export const STREAM_OUTCOMES = [
  'completed',
  'error_finish',
  'upstream_error',
  'empty',
  'aborted',
] as const;

/** How a streamed gateway response ended; absent from older senders. */
export const StreamOutcomeSchema = z.enum(STREAM_OUTCOMES);
export type StreamOutcome = z.infer<typeof StreamOutcomeSchema>;

export const ApiMetricsTokensSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  cacheHitTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});
export type ApiMetricsTokens = z.infer<typeof ApiMetricsTokensSchema>;

export const ApiMetricsParamsSchema = z.object({
  kiloUserId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  isAnonymous: z.boolean(),
  isStreaming: z.boolean(),
  userByok: z.boolean(),
  mode: z.string().min(1).optional(),
  provider: ProviderNameSchema,
  inferenceProvider: InferenceProviderSchema,
  requestedModel: z.string().min(1),
  resolvedModel: z.string().min(1),
  toolsAvailable: z.array(z.string().min(1)),
  toolsUsed: z.array(z.string().min(1)),
  ttfbMs: z.number().int().nonnegative(),
  completeRequestMs: z.number().int().nonnegative(),
  statusCode: z.number().int().min(100).max(599),
  streamOutcome: StreamOutcomeSchema.optional(),
  tokens: ApiMetricsTokensSchema.optional(),
});

/** Input shape of the wire contract; `inferenceProvider` stays optional for senders. */
export type ApiMetricsParams = z.input<typeof ApiMetricsParamsSchema>;
