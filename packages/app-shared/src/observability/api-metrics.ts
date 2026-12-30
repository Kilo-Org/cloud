import { z } from 'zod';

import { INFERENCE_PROVIDER_NAMES } from '../inference-provider-names';

export const API_METRICS_INGEST_PATH = '/ingest/api-metrics';

/**
 * Cloudflare Pipelines limits the records in one send. The sender and receiver
 * share these bounds so a batch accepted by the ingest route can be exported
 * with the same record count and serialized payload budget.
 */
export const API_METRICS_MAX_BATCH_RECORDS = 1_000;
export const API_METRICS_MAX_BATCH_BYTES = 1_000_000;

const utf8Encoder = new TextEncoder();

function serializedUtf8ByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).byteLength;
}

type ColumnMap<Entries extends readonly (readonly [string, string])[]> = {
  readonly [E in Entries[number] as E[0]]: E[1];
};

function toColumnMap<const Entries extends readonly (readonly [string, string])[]>(
  entries: Entries
): ColumnMap<Entries> {
  return Object.fromEntries(entries) as ColumnMap<Entries>;
}

/**
 * Ordered Analytics Engine field layouts for the `o11y_api_metrics` dataset.
 * Each entry is `[field, column]`; array order is the wire order written to
 * Analytics Engine and the column names are the single source SQL readers use.
 */
export const API_METRICS_BLOB_FIELDS = [
  ['provider', 'blob1'],
  ['resolvedModel', 'blob2'],
  ['clientName', 'blob3'],
  ['isError', 'blob4'],
  ['inferenceProvider', 'blob5'],
  ['userByok', 'blob6'],
  ['kiloUserId', 'blob7'],
  ['streamOutcome', 'blob8'],
  ['organizationId', 'blob9'],
  ['requestedModel', 'blob10'],
  ['mode', 'blob11'],
  ['isStreaming', 'blob12'],
  ['isAnonymous', 'blob13'],
  ['toolsAvailable', 'blob14'],
  ['toolsUsed', 'blob15'],
] as const;

export const API_METRICS_DOUBLE_FIELDS = [
  ['ttfbMs', 'double1'],
  ['completeRequestMs', 'double2'],
  ['statusCode', 'double3'],
  ['toolsAvailableCount', 'double4'],
  ['toolsUsedCount', 'double5'],
  ['inputTokens', 'double6'],
  ['outputTokens', 'double7'],
  ['cacheWriteTokens', 'double8'],
  ['cacheHitTokens', 'double9'],
  ['totalTokens', 'double10'],
] as const;

export type ApiMetricsBlobField = (typeof API_METRICS_BLOB_FIELDS)[number][0];
export type ApiMetricsDoubleField = (typeof API_METRICS_DOUBLE_FIELDS)[number][0];

export const API_METRICS_BLOB_COLUMNS = toColumnMap(API_METRICS_BLOB_FIELDS);
export const API_METRICS_DOUBLE_COLUMNS = toColumnMap(API_METRICS_DOUBLE_FIELDS);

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

/** A bounded, nonempty batch of metrics; every member is validated before any write. */
export const ApiMetricsBatchSchema = z
  .array(ApiMetricsParamsSchema)
  .min(1)
  .max(API_METRICS_MAX_BATCH_RECORDS)
  .refine(batch => serializedUtf8ByteLength(batch) <= API_METRICS_MAX_BATCH_BYTES, {
    message: 'metric batch exceeds the serialized byte limit',
  });

/** The ingest route accepts the legacy single object and bounded batches. */
export const ApiMetricsIngestSchema = z.union([ApiMetricsParamsSchema, ApiMetricsBatchSchema]);
export type ApiMetricsBatch = z.infer<typeof ApiMetricsBatchSchema>;
export type ApiMetricsIngest = z.infer<typeof ApiMetricsIngestSchema>;
