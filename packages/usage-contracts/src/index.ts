export * from './routing-metadata';
import { RETIRED_USAGE_KEYS } from './parse-usage-record';
export { parseUsageRecordWireBody } from './parse-usage-record';
import {
  MAX_LLM_USAGE_BATCH_SIZE,
  UsageRecordBatchRequestSchema,
  type UsageRecordBatchRequest,
  type UsageRecordRequest,
} from './usage-record';
export {
  BouncerUsageEventEnqueueSchema,
  MAX_LLM_USAGE_BATCH_SIZE,
  UsageRecordBatchRequestSchema,
  UsageRecordRequestSchema,
} from './usage-record';
export type {
  BouncerUsageEventEnqueue,
  UsageRecordBatchRequest,
  UsageRecordRequest,
} from './usage-record';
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

export { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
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
