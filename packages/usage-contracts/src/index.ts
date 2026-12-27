import { RoutingUsageMetadataSchema } from './routing-metadata';
export * from './routing-metadata';
import { RETIRED_USAGE_KEYS } from './parse-usage-record';
import { GatewayApiKindSchema, KiloOrganizationIdSchema } from './schema-types';
export { parseUsageRecordWireBody } from './parse-usage-record';
import { z } from 'zod';
import type { EnkryptUsageBatchQueueMessage, EnkryptUsageQueueMessage } from './enkrypt';
import type { ExaUsageQueueMessage } from './exa';

export const USAGE_CLASS_LIMIT_HEADER = 'x-usage-class-limit';

/** Value of `x-usage-class-limit` for the dedicated non-LLM writer ceiling. */
export const USAGE_CLASS_LIMIT_NON_LLM = 'non_llm';

/** Canonical primary LLM usage-write endpoint path (POST). */
export const LLM_USAGE_WRITE_PATH = '/api/internal/usage/record';

/** Header carrying the writer source used for grants, queue admission, and telemetry. */
export const USAGE_WRITE_SOURCE_HEADER = 'x-usage-write-source';

export const USAGE_WRITE_SOURCES = {
  QUEUE: 'queue',
  REGION_HANDOFF: 'region_handoff',
} as const;

export type UsageWriteSource = (typeof USAGE_WRITE_SOURCES)[keyof typeof USAGE_WRITE_SOURCES];

export function isUsageWriteSource(value: string | null | undefined): value is UsageWriteSource {
  return value === USAGE_WRITE_SOURCES.QUEUE || value === USAGE_WRITE_SOURCES.REGION_HANDOFF;
}

/**
 * Runtime-neutral contract for usage-writer telemetry shared by the web emitters
 * and the o11y health query. Keep all route, event, field, caller, class,
 * entrypoint, and outcome literals here so the query cannot drift from the
 * emitted lines.
 */
export const USAGE_WRITER_TELEMETRY = {
  route: LLM_USAGE_WRITE_PATH,
  events: {
    admission: 'usage_writer_admission',
    completion: 'usage_record_completion',
  },
  fields: {
    event: 'event',
    writerCaller: 'writer_caller',
    writerClass: 'writer_class',
    entrypoint: 'entrypoint',
    outcome: 'outcome',
    sampleRate: 'sample_rate',
  },
  writerCaller: {
    queue: USAGE_WRITE_SOURCES.QUEUE,
  },
  writerClass: {
    queue: 'queue',
    nonLlm: USAGE_CLASS_LIMIT_NON_LLM,
  },
  entrypoints: {
    gateway: 'gateway',
    writerEndpoint: 'writer_endpoint',
    unknown: 'unknown',
  },
  outcomes: {
    admitted: 'admitted',
    rejected: 'rejected',
    recorded: 'recorded',
    duplicate: 'duplicate',
    error: 'error',
    notRecorded: 'not_recorded',
  },
} as const;

export {
  ABUSE_CLASSIFICATION,
  GatewayApiKindSchema,
  KiloOrganizationIdSchema,
  USAGE_DIMENSION_MAX_LENGTH,
} from './schema-types';
export type { AbuseClassification, GatewayApiKind, KiloOrganizationId } from './schema-types';
export {
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  ENKRYPT_USAGE_QUEUE_KIND,
  EXA_USAGE_QUEUE_KIND,
  TAGGED_USAGE_QUEUE_KINDS,
  USAGE_QUEUE_ENVELOPE_VERSION,
  createTaggedQueueMessage,
  isTaggedUsageQueueKind,
  taggedQueueMessageSchema,
} from './queue-envelope';
export type { TaggedUsageQueueKind } from './queue-envelope';
export {
  EXA_ALLOWED_PATHS,
  EXA_MAX_COST_MICRODOLLARS_PER_CALL,
  EXA_USAGE_FEATURE_ID_MAX_LENGTH,
  EXA_USAGE_TYPE_MAX_LENGTH,
  EXA_USAGE_WRITE_PATH,
  ExaUsageBatchWriteResponseSchema,
  ExaUsageBatchWriteSchema,
  ExaUsageQueueMessageSchema,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  MAX_EXA_USAGE_BATCH_SIZE,
  createExaUsageQueueMessage,
  isExaAllowedPath,
} from './exa';
export type {
  ExaAllowedPath,
  ExaUsageBatchWrite,
  ExaUsageBatchWriteInput,
  ExaUsageBatchWriteResponse,
  ExaUsageQueueMessage,
  ExaUsageRecord,
  ExaUsageWriteResponse,
} from './exa';
export {
  ENKRYPT_DETECTOR_IDS,
  ENKRYPT_GUARDRAIL_DECISIONS,
  ENKRYPT_GUARDRAIL_DIRECTIONS,
  ENKRYPT_REQUESTED_MODEL_MAX_LENGTH,
  ENKRYPT_USAGE_WRITE_PATH,
  EnkryptUsageBatchQueueMessageSchema,
  EnkryptUsageBatchWriteResponseSchema,
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageQueueMessageSchema,
  EnkryptUsageWriteResponseSchema,
  EnkryptUsageWriteSchema,
  MAX_ENKRYPT_CREDITS_PER_CALL,
  MAX_ENKRYPT_USAGE_BATCH_SIZE,
  createEnkryptUsageBatchQueueMessage,
  createEnkryptUsageQueueMessage,
} from './enkrypt';
export type {
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
  EnkryptUsageBatchQueueMessage,
  EnkryptUsageBatchWrite,
  EnkryptUsageBatchWriteInput,
  EnkryptUsageBatchWriteResponse,
  EnkryptUsageQueueMessage,
  EnkryptUsageWrite,
  EnkryptUsageWriteInput,
  EnkryptUsageWriteResponse,
} from './enkrypt';
export {
  isUsageIngestPublishPath,
  USAGE_INGEST_ENKRYPT_USAGE_PATH,
  USAGE_INGEST_EXA_USAGE_PATH,
  USAGE_INGEST_PUBLISH_PATHS,
  USAGE_INGEST_USAGE_PATH,
  usageIngestPublishUrl,
} from './usage-ingest-publish';
export type { UsageIngestPublishPath } from './usage-ingest-publish';
export {
  USAGE_WRITER_ADMISSION_REJECTION_REASONS,
  USAGE_WRITER_OVERLOADED_ERROR,
  UsageWriterAdmissionRejectionSchema,
} from './usage-writer-admission';
export type {
  UsageWriterAdmissionRejection,
  UsageWriterAdmissionRejectionReason,
} from './usage-writer-admission';

/** PostgreSQL `bigint` columns surfaced to JS as `number`. */
const bigintAsNumber = z.number().int().safe();

const CoreUsageSchema = z.object({
  id: z.uuid(),
  kilo_user_id: z.string(),
  cost: bigintAsNumber,
  input_tokens: bigintAsNumber,
  output_tokens: bigintAsNumber,
  cache_write_tokens: bigintAsNumber,
  cache_hit_tokens: bigintAsNumber,
  created_at: z.iso.datetime(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  requested_model: z.string().nullable(),
  has_error: z.boolean(),
  organization_id: KiloOrganizationIdSchema.nullable(),
  inference_provider: z.string().nullable(),
  project_id: z.string().nullable(),
});

const UsageMetadataSchema = z.object({
  ...RoutingUsageMetadataSchema.shape,
  id: z.string(),
  created_at: z.iso.datetime(),
  http_x_forwarded_for: z.string().nullable(),
  http_x_vercel_ip_city: z.string().nullable(),
  http_x_vercel_ip_country: z.string().nullable(),
  http_x_vercel_ja4_digest: z.string().nullable(),
  http_user_agent: z.string().nullable(),
  status_code: z.number().int().nullable(),
  finish_reason: z.string().nullable(),
  latency: z.number().nullable(),
  generation_time: z.number().nullable(),
  is_byok: z.boolean().nullable(),
  is_user_byok: z.boolean(),
  streamed: z.boolean().nullable(),
  cancelled: z.boolean().nullable(),
  editor_name: z.string().nullable(),
  api_kind: GatewayApiKindSchema.nullable(),
  has_tools: z.boolean().nullable(),
  machine_id: z.string().nullable(),
  feature: z.string().nullable(),
  session_id: z.string().nullable(),
  // Additive like system_prompt_kind: older senders omit it. The client's
  // per-message id from `x-kilo-request`, joinable to PostHog parentMessageID.
  client_request_id: z.string().nullable().default(null),
  mode: z.string().nullable(),
  auto_model: z.string().nullable(),
  // Like bouncer_usage_event, older gateway senders omit this additive field.
  // Default it to null so parsed metadata still satisfies UsageMetaData.
  reasoning_setting: z.string().nullable().default(null),
  // Additive like reasoning_setting: older senders omit it.
  inference_region: z.string().nullable().default(null),
  market_cost: bigintAsNumber.nullable(),
  // Additive like reasoning_setting: older senders omit it.
  non_inference_cost: bigintAsNumber.nullable().default(null),
  is_free: z.boolean().nullable(),
  // Additive like reasoning_setting: older senders omit it. Plain text rather than an enum, so a
  // kind added on a newer sender never rejects the record on an older receiver.
  system_prompt_kind: z.string().nullable().default(null),
});

/**
 * The Bouncer usage event to enqueue in the usage-write transaction, for a request whose decide
 * verdict said `spendWatch`. `payload` is the shaped usage-event wire body; the outbox row's owner
 * is `core.kilo_user_id`.
 */
export const BouncerUsageEventEnqueueSchema = z.object({
  request_id: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

export type BouncerUsageEventEnqueue = z.infer<typeof BouncerUsageEventEnqueueSchema>;

/**
 * Wire contract for the web app's usage record endpoint (POST).
 *
 * Preserve `core.id` across delivery attempts. Transport selection, handoff and
 * direct fallback are gateway policy; see packages/web-shared/AGENTS.md, “Usage transport”.
 *
 * Invariants this schema deliberately encodes:
 *
 * - Nullable fields use `.nullable()`. Except for additive rollout fields that
 *   default to null, missing keys are rejected: `JSON.stringify` drops
 *   `undefined`-valued keys, and `null` is load-bearing here.
 *   The retired metadata keys `user_prompt_prefix`, `system_prompt_prefix`,
 *   `abuse_delay`, and `abuse_downgraded_from` are no longer in the schema and
 *   senders no longer put them on the wire. A record from an older sender that
 *   still carries them, such as one already queued or stored for retry, parses
 *   with them stripped and they are never persisted.
 *   The same holds for the keys in `RETIRED_USAGE_KEYS`, including
 *   `metadata.system_prompt_length` and `metadata.max_tokens`, except that senders
 *   still put them on the wire through `toUsageRecordWireBody` until every
 *   receiver runs this schema. That includes `metadata.message_id`: the upstream
 *   response id is archived in R2 and never persisted, so a receiver that still
 *   requires the key gets the `'<missing>'` sentinel.
 * - `created_at` is validated as strict ISO 8601. Both `core.created_at` and
 *   `metadata.created_at` come from `new Date().toISOString()` on the sender, so
 *   this holds by construction. It would NOT hold for a value read back out of
 *   PostgreSQL, which has shape `2026-04-29 01:16:12.945+00` — see
 *   `packages/db/AGENTS.md` "Timestamp boundaries". Keep the strict validator so
 *   a DB-shaped timestamp can never enter this path.
 * - `core.cost`, the four core token counters,
 *   `metadata.non_inference_cost`, `metadata.market_cost`, and
 *   `prior_microdollar_usage` (which is `kilocode_users.microdollars_used`) are
 *   PostgreSQL `bigint` mapped to JS `number`, so they are validated as safe
 *   integers.
 *
 * NUL-byte sanitization (`stripNulBytesInPlace`) happens on the sender inside
 * `toInsertableDbUsageRecord`, before serialization. `JSON.stringify` preserves
 * `\u0000` happily, so that sanitization is part of the sending contract: do not
 * move it to the receiver.
 */
export const UsageRecordRequestSchema = z.object({
  core: CoreUsageSchema,
  metadata: UsageMetadataSchema,
  prior_microdollar_usage: bigintAsNumber,
  posthog_distinct_id: z.string().nullable(),
  // Optional, unlike the fields above: a sender from before this field existed omits it, and that
  // must still record the billing row. Null or absent means no outbox row.
  bouncer_usage_event: BouncerUsageEventEnqueueSchema.nullable().optional(),
});

export type UsageRecordRequest = z.infer<typeof UsageRecordRequestSchema>;

/** Most LLM usage records one batch write may carry. */
export const MAX_LLM_USAGE_BATCH_SIZE = 32;

/** Wire contract for a bounded batch of LLM usage requests written together. */
export const UsageRecordBatchRequestSchema = z.strictObject({
  records: z.array(UsageRecordRequestSchema).min(1).max(MAX_LLM_USAGE_BATCH_SIZE),
});

export type UsageRecordBatchRequest = z.infer<typeof UsageRecordBatchRequestSchema>;

/**
 * The body to put on the wire for an LLM usage record. Older receivers still require the retired
 * keys and new receivers strip them. Remove once every receiver runs a schema without them.
 */
export function toUsageRecordWireBody(request: UsageRecordRequest) {
  return {
    ...request,
    core: { ...request.core, ...RETIRED_USAGE_KEYS.core },
    metadata: { ...request.metadata, ...RETIRED_USAGE_KEYS.metadata },
  };
}

export type LlmUsageQueueMessage = UsageRecordRequest;

/**
 * One message on the shared usage queue. The LLM variant stays an untagged
 * `UsageRecordRequest` for wire compatibility; every non-LLM usage message is
 * the tagged envelope built by `taggedQueueMessageSchema`, whose `kind` marks it
 * apart from the LLM body and whose `v` is the envelope version.
 */
export type UsageQueueMessage =
  | LlmUsageQueueMessage
  | EnkryptUsageQueueMessage
  | EnkryptUsageBatchQueueMessage
  | ExaUsageQueueMessage;

/**
 * `recorded` and `duplicate` confirm persistence, not completion of best-effort
 * post-commit work. `not_recorded` means the writer returned no result; it does
 * not establish that an earlier attempt failed to commit.
 */
export const UsageRecordResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['recorded', 'duplicate']),
    result: z.object({
      // The usage ID is the request's `core.id`.
      usageId: z.uuid(),
      // The writer echoes `core.created_at`; accept older PostgreSQL-formatted replies too.
      createdAt: z.string(),
      newMicrodollarsUsed: z.number().nullable(),
    }),
  }),
  z.object({
    status: z.literal('not_recorded'),
    result: z.null(),
  }),
]);

export type UsageRecordResponse = z.infer<typeof UsageRecordResponseSchema>;

/** One response per batch record, in the request's record order. */
export const UsageRecordBatchResponseSchema = z.strictObject({
  results: z.array(UsageRecordResponseSchema).min(1).max(MAX_LLM_USAGE_BATCH_SIZE),
});

export type UsageRecordBatchResponse = z.infer<typeof UsageRecordBatchResponseSchema>;

/** Wire contract for a bounded batch of LLM usage records written together. */
export const LlmUsageBatchWriteSchema = UsageRecordBatchRequestSchema;

export type LlmUsageBatchWrite = UsageRecordBatchRequest;

export type LlmUsageBatchWriteInput = z.input<typeof LlmUsageBatchWriteSchema>;

/** One status per LLM batch record, in the request's record order. */
export const LlmUsageBatchWriteResponseSchema = UsageRecordBatchResponseSchema;

export type LlmUsageBatchWriteResponse = UsageRecordBatchResponse;
