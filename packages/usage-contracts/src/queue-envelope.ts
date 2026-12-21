import { z } from 'zod';

/** Version written into every tagged usage queue envelope. */
export const USAGE_QUEUE_ENVELOPE_VERSION = 1 as const;

/** `kind` for one Enkrypt usage record. */
export const ENKRYPT_USAGE_QUEUE_KIND = 'enkrypt_usage' as const;

/** `kind` for a bounded batch of Enkrypt usage records. */
export const ENKRYPT_USAGE_BATCH_QUEUE_KIND = 'enkrypt_usage_batch' as const;

/** `kind` for one Exa usage record. */
export const EXA_USAGE_QUEUE_KIND = 'exa_usage' as const;

/** Every tagged usage queue kind, shared by the schemas, builders, and consumer. */
export const TAGGED_USAGE_QUEUE_KINDS = [
  ENKRYPT_USAGE_QUEUE_KIND,
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  EXA_USAGE_QUEUE_KIND,
] as const;

export type TaggedUsageQueueKind = (typeof TAGGED_USAGE_QUEUE_KINDS)[number];

const taggedUsageQueueKindSet: ReadonlySet<string> = new Set(TAGGED_USAGE_QUEUE_KINDS);

export function isTaggedUsageQueueKind(kind: unknown): kind is TaggedUsageQueueKind {
  return typeof kind === 'string' && taggedUsageQueueKindSet.has(kind);
}

/**
 * The one tagged envelope for a non-LLM usage message on the shared usage queue: `kind` marks the
 * message and `v` is the envelope version. `kind` is what separates a tagged non-LLM message from
 * an LLM usage message, which is always sent untagged for wire compatibility.
 */
export function taggedQueueMessageSchema<
  Kind extends TaggedUsageQueueKind,
  RecordSchema extends z.ZodType,
>(kind: Kind, record: RecordSchema) {
  return z.strictObject({
    kind: z.literal(kind),
    v: z.literal(USAGE_QUEUE_ENVELOPE_VERSION),
    record,
  });
}

/** Wraps a parsed record in the canonical tagged envelope. */
export function createTaggedQueueMessage<Kind extends TaggedUsageQueueKind, Record>(
  kind: Kind,
  record: Record
) {
  return { kind, v: USAGE_QUEUE_ENVELOPE_VERSION, record };
}
