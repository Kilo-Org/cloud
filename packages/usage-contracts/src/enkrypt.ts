import * as z from 'zod';

import {
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  ENKRYPT_USAGE_QUEUE_KIND,
  createTaggedQueueMessage,
  taggedQueueMessageSchema,
} from './queue-envelope';
import { GatewayApiKindSchema, KiloOrganizationIdSchema } from './schema-types';

/**
 * The enabled detectors cost at most 53 credits per call (`injection_attack` caps at 50), so a
 * larger header value is an Enkrypt bug. Clamping keeps the ledger insert and the balance debit
 * within column range instead of failing in the deferred write.
 */
export const MAX_ENKRYPT_CREDITS_PER_CALL = 1_000;

export const ENKRYPT_USAGE_WRITE_PATH = '/api/internal/enkrypt-usage/record';

/** Most usage records one batch write may carry. */
export const MAX_ENKRYPT_USAGE_BATCH_SIZE = 32;

/** The `usage_model` dictionary's cap, which the gateway applies before publishing. */
export const ENKRYPT_REQUESTED_MODEL_MAX_LENGTH = 256;

export const ENKRYPT_DETECTOR_IDS = [
  'injection_attack',
  'pii',
  'keyword_detector',
  'topic_detector',
  'policy_violation',
  'toxicity',
  'nsfw',
  'bias',
  'sponge_attack',
] as const;

export type EnkryptDetectorId = (typeof ENKRYPT_DETECTOR_IDS)[number];

export const ENKRYPT_GUARDRAIL_DECISIONS = ['allowed', 'blocked', 'error'] as const;

export type EnkryptGuardrailDecision = (typeof ENKRYPT_GUARDRAIL_DECISIONS)[number];

export const ENKRYPT_GUARDRAIL_DIRECTIONS = ['input', 'output'] as const;

export type EnkryptGuardrailDirection = (typeof ENKRYPT_GUARDRAIL_DIRECTIONS)[number];

/**
 * Wire contract for the Enkrypt usage record endpoint:
 *
 * `id` and `occurredAt` are fixed once per Enkrypt call and are the writer's idempotency key,
 * so every resend must reuse them.
 */
export const EnkryptUsageWriteSchema = z.strictObject({
  id: z.uuid(),
  occurredAt: z.iso.datetime({ offset: true }),
  organizationId: KiloOrganizationIdSchema,
  kiloUserId: z.string().min(1),
  sessionId: z.string().nullable(),
  /** The request's `microdollar_usage` id, also when the guardrail blocked it before inference. */
  microdollarUsageId: z.uuid(),
  /**
   * The model id the client requested, lowercased. Optional so writes from a gateway deployed
   * before it stay valid; the ledger stores those without a requested model.
   */
  requestedModel: z.string().min(1).max(ENKRYPT_REQUESTED_MODEL_MAX_LENGTH).optional(),
  /** The request's project id. Optional like `requestedModel`. */
  projectId: z.string().min(1).nullable().optional(),
  /**
   * The call belongs to an authenticated benchmark case. Optional so a gateway or web app
   * deployed before the field stays compatible.
   */
  benchmarkCase: z.boolean().optional(),
  /** OBSOLETE: not stored. Accepted so writes from a gateway deployed before its removal stay valid. */
  apiKind: GatewayApiKindSchema.optional(),
  decision: z.enum(ENKRYPT_GUARDRAIL_DECISIONS),
  creditsCost: z.number().nonnegative().max(MAX_ENKRYPT_CREDITS_PER_CALL).nullable(),
  addedLatencyMs: z.number().int().nonnegative().nullable(),
  /** Optional so input calls stay compatible with a gateway or web app deployed before it. */
  guardrail: z.enum(ENKRYPT_GUARDRAIL_DIRECTIONS).default('input'),
  /**
   * The detectors that fired on this call, blocking or log-only. Omitted when none fired, so a
   * call without a detection stays compatible with a web app deployed before the field.
   */
  detectorsFired: z.array(z.enum(ENKRYPT_DETECTOR_IDS)).nonempty().optional(),
  /**
   * UTF-16 code units this call sent to Enkrypt: segments no cached verdict covers, packed into one
   * call, including the separators between them and the headers of split segments. Optional so
   * writes from a gateway deployed before it stay valid.
   */
  scannedCharacters: z.int32().nonnegative().optional(),
  /**
   * OBSOLETE: not stored; the guardrail report in the request's provider metadata keeps each
   * scan's `total_characters`. Accepted so writes from a gateway deployed before its removal stay
   * valid.
   */
  totalCharacters: z.int32().nonnegative().optional(),
});

export type EnkryptUsageWrite = z.infer<typeof EnkryptUsageWriteSchema>;

export type EnkryptUsageWriteInput = z.input<typeof EnkryptUsageWriteSchema>;

/**
 * `duplicate` means an earlier delivery of the same usage id already committed it and its debit.
 * `usageId` echoes the written id. It is optional so a sender accepts replies from a writer
 * deployed before the echo; a sender that receives it must check that it matches.
 */
export const EnkryptUsageWriteResponseSchema = z.strictObject({
  status: z.enum(['recorded', 'duplicate']),
  usageId: z.uuid().optional(),
});

/** Wire contract for a batch of Enkrypt usage records written together. */
export const EnkryptUsageBatchWriteSchema = z.strictObject({
  records: z.array(EnkryptUsageWriteSchema).min(1).max(MAX_ENKRYPT_USAGE_BATCH_SIZE),
});

export type EnkryptUsageBatchWrite = z.infer<typeof EnkryptUsageBatchWriteSchema>;

export type EnkryptUsageBatchWriteInput = z.input<typeof EnkryptUsageBatchWriteSchema>;

/** One status per batch record, in the request's record order. */
export const EnkryptUsageBatchWriteResponseSchema = z.strictObject({
  results: z.array(EnkryptUsageWriteResponseSchema).min(1).max(MAX_ENKRYPT_USAGE_BATCH_SIZE),
});

export type EnkryptUsageBatchWriteResponse = z.infer<typeof EnkryptUsageBatchWriteResponseSchema>;

export type EnkryptUsageWriteResponse = z.infer<typeof EnkryptUsageWriteResponseSchema>;

/** Envelope carrying an `EnkryptUsageWriteSchema` record on the shared usage queue. */
export const EnkryptUsageQueueMessageSchema = taggedQueueMessageSchema(
  ENKRYPT_USAGE_QUEUE_KIND,
  EnkryptUsageWriteSchema
);

export type EnkryptUsageQueueMessage = z.infer<typeof EnkryptUsageQueueMessageSchema>;

/** Builds the canonical queue envelope for one Enkrypt usage record. */
export function createEnkryptUsageQueueMessage(
  record: EnkryptUsageWrite
): EnkryptUsageQueueMessage {
  return createTaggedQueueMessage(ENKRYPT_USAGE_QUEUE_KIND, record);
}

/** Envelope carrying bounded `EnkryptUsageBatchWriteSchema` records on the usage queue. */
export const EnkryptUsageBatchQueueMessageSchema = taggedQueueMessageSchema(
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  EnkryptUsageBatchWriteSchema
);

export type EnkryptUsageBatchQueueMessage = z.infer<typeof EnkryptUsageBatchQueueMessageSchema>;

/** Builds the canonical queue envelope for a bounded Enkrypt usage batch. */
export function createEnkryptUsageBatchQueueMessage(
  record: EnkryptUsageBatchWrite
): EnkryptUsageBatchQueueMessage {
  return createTaggedQueueMessage(ENKRYPT_USAGE_BATCH_QUEUE_KIND, record);
}
