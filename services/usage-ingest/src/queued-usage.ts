import {
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  ENKRYPT_USAGE_QUEUE_KIND,
  EXA_USAGE_QUEUE_KIND,
  EnkryptUsageBatchQueueMessageSchema,
  EnkryptUsageQueueMessageSchema,
  ExaUsageQueueMessageSchema,
  USAGE_QUEUE_ENVELOPE_VERSION,
  UsageRecordRequestSchema,
  isTaggedUsageQueueKind,
  parseUsageRecordWireBody,
  type EnkryptUsageWrite,
  type ExaUsageRecord,
  type LlmUsageQueueMessage,
  type TaggedUsageQueueKind,
} from '@kilocode/usage-contracts';

export type QueuedUsage =
  | { kind: 'llm'; usage: LlmUsageQueueMessage }
  | { kind: typeof ENKRYPT_USAGE_QUEUE_KIND; record: EnkryptUsageWrite }
  | { kind: typeof ENKRYPT_USAGE_BATCH_QUEUE_KIND; records: EnkryptUsageWrite[] }
  | { kind: typeof EXA_USAGE_QUEUE_KIND; record: ExaUsageRecord }
  | {
      kind: 'invalid';
      usageKind: 'llm' | TaggedUsageQueueKind | 'unknown';
      reason: 'invalid_event' | 'unsupported_kind';
    };

/**
 * LLM usage is published untagged, and its ingress schema strips unknown keys, so a body with its
 * own `kind` key is always a tagged non-LLM message.
 */
export function parseQueuedUsage(body: unknown): QueuedUsage {
  if (typeof body !== 'object' || body === null || !Object.hasOwn(body, 'kind')) {
    const wireBody = parseUsageRecordWireBody(body);
    if (wireBody !== null) return { kind: 'llm', usage: wireBody };
    const parsed = UsageRecordRequestSchema.safeParse(body);
    return parsed.success
      ? { kind: 'llm', usage: parsed.data }
      : { kind: 'invalid', usageKind: 'llm', reason: 'invalid_event' };
  }
  const tagged: { kind?: unknown; v?: unknown } = body;
  if (!isTaggedUsageQueueKind(tagged.kind)) {
    return { kind: 'invalid', usageKind: 'unknown', reason: 'unsupported_kind' };
  }
  if (tagged.v !== USAGE_QUEUE_ENVELOPE_VERSION) {
    return { kind: 'invalid', usageKind: tagged.kind, reason: 'unsupported_kind' };
  }
  switch (tagged.kind) {
    case EXA_USAGE_QUEUE_KIND: {
      const parsed = ExaUsageQueueMessageSchema.safeParse(body);
      return parsed.success
        ? { kind: EXA_USAGE_QUEUE_KIND, record: parsed.data.record }
        : { kind: 'invalid', usageKind: EXA_USAGE_QUEUE_KIND, reason: 'invalid_event' };
    }
    case ENKRYPT_USAGE_BATCH_QUEUE_KIND: {
      const parsed = EnkryptUsageBatchQueueMessageSchema.safeParse(body);
      return parsed.success
        ? { kind: ENKRYPT_USAGE_BATCH_QUEUE_KIND, records: parsed.data.record.records }
        : { kind: 'invalid', usageKind: ENKRYPT_USAGE_BATCH_QUEUE_KIND, reason: 'invalid_event' };
    }
    case ENKRYPT_USAGE_QUEUE_KIND: {
      const parsed = EnkryptUsageQueueMessageSchema.safeParse(body);
      return parsed.success
        ? { kind: ENKRYPT_USAGE_QUEUE_KIND, record: parsed.data.record }
        : { kind: 'invalid', usageKind: ENKRYPT_USAGE_QUEUE_KIND, reason: 'invalid_event' };
    }
    default: {
      const unreachable: never = tagged.kind;
      void unreachable;
      return { kind: 'invalid', usageKind: unreachable, reason: 'unsupported_kind' };
    }
  }
}
