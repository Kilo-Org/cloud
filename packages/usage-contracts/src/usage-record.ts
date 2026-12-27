import { z } from 'zod';
import { RoutingUsageMetadataSchema } from './routing-metadata';
import { GatewayApiKindSchema, KiloOrganizationIdSchema } from './schema-types';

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
