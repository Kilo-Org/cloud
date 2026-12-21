import {
  EnkryptUsageBatchQueueMessageSchema,
  EnkryptUsageQueueMessageSchema,
  ExaUsageQueueMessageSchema,
  USAGE_QUEUE_ENVELOPE_VERSION,
  UsageRecordRequestSchema,
  isTaggedUsageQueueKind,
  type EnkryptUsageWrite,
  type ExaUsageRecord,
  type LlmUsageQueueMessage,
  type TaggedUsageQueueKind,
} from '@kilocode/usage-contracts';

export type QueuedUsage =
  | { kind: 'llm'; usage: LlmUsageQueueMessage }
  | { kind: 'enkrypt_usage'; record: EnkryptUsageWrite }
  | { kind: 'enkrypt_usage_batch'; records: EnkryptUsageWrite[] }
  | { kind: 'exa_usage'; record: ExaUsageRecord }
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
  if (tagged.kind === 'exa_usage') {
    const parsed = ExaUsageQueueMessageSchema.safeParse(body);
    return parsed.success
      ? { kind: 'exa_usage', record: parsed.data.record }
      : { kind: 'invalid', usageKind: 'exa_usage', reason: 'invalid_event' };
  }
  if (tagged.kind === 'enkrypt_usage_batch') {
    const parsed = EnkryptUsageBatchQueueMessageSchema.safeParse(body);
    return parsed.success
      ? { kind: 'enkrypt_usage_batch', records: parsed.data.record.records }
      : { kind: 'invalid', usageKind: 'enkrypt_usage_batch', reason: 'invalid_event' };
  }
  const parsed = EnkryptUsageQueueMessageSchema.safeParse(body);
  return parsed.success
    ? { kind: 'enkrypt_usage', record: parsed.data.record }
    : { kind: 'invalid', usageKind: 'enkrypt_usage', reason: 'invalid_event' };
}
