import { describe, expect, test } from 'vitest';

import {
  ENKRYPT_USAGE_BATCH_QUEUE_KIND,
  ENKRYPT_USAGE_QUEUE_KIND,
  EXA_USAGE_QUEUE_KIND,
  EnkryptUsageBatchQueueMessageSchema,
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageQueueMessageSchema,
  EnkryptUsageWriteSchema,
  ExaUsageQueueMessageSchema,
  ExaUsageRecordSchema,
  TAGGED_USAGE_QUEUE_KINDS,
  USAGE_QUEUE_ENVELOPE_VERSION,
  createEnkryptUsageBatchQueueMessage,
  createEnkryptUsageQueueMessage,
  createExaUsageQueueMessage,
  isTaggedUsageQueueKind,
} from './index';

const enkryptWrite = EnkryptUsageWriteSchema.parse({
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  occurredAt: '2026-11-06T12:00:00.000Z',
  organizationId: '9b2d7c4e-1f3a-4b5c-8d6e-7f8a9b0c1d2e',
  kiloUserId: 'oauth/github:12345',
  sessionId: 'ses_guardrail',
  microdollarUsageId: '6c1f0a2b-3d4e-4f5a-8b6c-7d8e9f0a1b2c',
  requestedModel: 'anthropic/claude-sonnet-4.5',
  projectId: 'github.com/kilo-org/cloud',
  decision: 'blocked',
  creditsCost: 7,
  addedLatencyMs: 212,
  guardrail: 'output',
});

const enkryptBatch = EnkryptUsageBatchWriteSchema.parse({ records: [enkryptWrite] });

const exaRecord = ExaUsageRecordSchema.parse({
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  occurredAt: '2026-11-06T12:00:00.000Z',
  userId: 'oauth/github:12345',
  organizationId: '9b2d7c4e-1f3a-4b5c-8d6e-7f8a9b0c1d2e',
  path: '/search',
  costMicrodollars: 7000,
  chargedToBalance: true,
  freeAllowanceMicrodollars: 10_000_000,
  featureId: 'kiloclaw',
  type: 'deep',
});

describe('usage queue envelope contract', () => {
  test('keeps the wire version pinned at 1 across builders and schemas', () => {
    expect(USAGE_QUEUE_ENVELOPE_VERSION).toBe(1);

    const expectRoundTrip = (
      message: { v: number },
      schema: {
        parse(value: unknown): unknown;
        safeParse(value: unknown): { success: boolean };
      }
    ) => {
      expect(message.v).toBe(1);
      expect(schema.parse(message)).toStrictEqual(message);
      expect(schema.safeParse({ ...message, v: 2 }).success).toBe(false);
    };

    expectRoundTrip(createEnkryptUsageQueueMessage(enkryptWrite), EnkryptUsageQueueMessageSchema);
    expectRoundTrip(
      createEnkryptUsageBatchQueueMessage(enkryptBatch),
      EnkryptUsageBatchQueueMessageSchema
    );
    expectRoundTrip(createExaUsageQueueMessage(exaRecord), ExaUsageQueueMessageSchema);
  });

  test('defines each tagged kind once and agrees with the schema literals', () => {
    expect(TAGGED_USAGE_QUEUE_KINDS).toEqual(['enkrypt_usage', 'enkrypt_usage_batch', 'exa_usage']);
    expect(
      createEnkryptUsageQueueMessage(enkryptWrite).kind === ENKRYPT_USAGE_QUEUE_KIND &&
        createEnkryptUsageBatchQueueMessage(enkryptBatch).kind === ENKRYPT_USAGE_BATCH_QUEUE_KIND &&
        createExaUsageQueueMessage(exaRecord).kind === EXA_USAGE_QUEUE_KIND
    ).toBe(true);

    for (const kind of TAGGED_USAGE_QUEUE_KINDS) expect(isTaggedUsageQueueKind(kind)).toBe(true);
    expect(isTaggedUsageQueueKind('llm')).toBe(false);
    expect(isTaggedUsageQueueKind('unknown')).toBe(false);
    expect(isTaggedUsageQueueKind(undefined)).toBe(false);
  });
});
