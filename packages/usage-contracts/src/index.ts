import { RoutingUsageMetadataSchema } from './routing-metadata';
export * from './routing-metadata';
import {
  ABUSE_CLASSIFICATION,
  GatewayApiKindSchema,
  KiloOrganizationIdSchema,
} from './schema-types';
import { z } from 'zod';
import type { EnkryptUsageBatchQueueMessage, EnkryptUsageQueueMessage } from './enkrypt';
import type { ExaUsageQueueMessage } from './exa';

export const USAGE_CLASS_LIMIT_HEADER = 'x-usage-class-limit';

export {
  ABUSE_CLASSIFICATION,
  GatewayApiKindSchema,
  KiloOrganizationIdSchema,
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
  ExaUsageQueueMessageSchema,
  ExaUsageRecordSchema,
  ExaUsageWriteResponseSchema,
  createExaUsageQueueMessage,
  isExaAllowedPath,
} from './exa';
export type {
  ExaAllowedPath,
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
 * The AI gateway deployment runs in both Frankfurt and SFO, while the
 * PostgreSQL primary is Frankfurt-only. The usage
 * write holds row locks on `kilocode_users` / `organizations` /
 * `organization_user_usage` across several sequential statements, so from SFO
 * the lock hold is dominated by transatlantic round trips rather than database
 * work.
 *
 * Selected usage is normally published to the configured queue transport, and
 * the production consumer calls the Frankfurt-local endpoint, which persists
 * idempotently by usage ID, so a redelivery does not create a second debit. HTTP
 * 202 means the queue accepted the event, not that a row or debit was
 * committed. Transport selection per deployment, the SFO handoff and its
 * fallback, the Frankfurt-local unselected write, and where a selected record
 * may fall back to a direct write are policy, documented once in
 * `packages/web-shared/AGENTS.md` ("AI gateway database and Redis access").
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

/** Keys retired from the schema that older receivers still require. */
const RETIRED_USAGE_KEYS = {
  core: { cache_discount: null, abuse_classification: ABUSE_CLASSIFICATION.NOT_CLASSIFIED },
  metadata: {
    http_x_vercel_ip_latitude: null,
    http_x_vercel_ip_longitude: null,
    has_middle_out_transform: null,
    upstream_id: null,
    moderation_latency: null,
    system_prompt_length: null,
    max_tokens: null,
    // A string, unlike the null keys above: older receivers declare `message_id: z.string()`, so
    // null would fail their parse.
    message_id: '<missing>',
  },
} as const;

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
 * `duplicate` means the usage row already existed, so this delivery was a retry
 * of a call that had already committed. Callers must treat it as success: the
 * row is persisted and its post-commit side effects ran on the first delivery.
 *
 * `not_recorded` mirrors today's local behaviour where `insertUsageRecord`
 * swallows database errors and returns `null`, so no row was committed.
 *
 * The status decides the shape: a `recorded` or `duplicate` reply always carries
 * the `result`, and a `not_recorded` reply carries a null `result`, so a caller
 * that checks the status never needs a null check.
 */
export const UsageRecordResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['recorded', 'duplicate']),
    result: z.object({
      // The writer echoes the inserted `microdollar_usage.id`, which is the
      // request's `core.id` (validated as a UUID above) or a generated UUID.
      usageId: z.uuid(),
      // Stays a plain string: this is read back out of PostgreSQL, so the
      // strict-ISO rule for `created_at` above does not apply. See
      // packages/db/AGENTS.md "Timestamp boundaries".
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
