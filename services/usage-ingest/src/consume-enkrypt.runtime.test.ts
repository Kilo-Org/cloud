import type { RequestListener } from 'node:http';
import { expect, it } from 'vitest';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import {
  describeTaggedConsumerRuntime,
  withTaggedConsumerRuntime,
} from './tagged-consumer.test-fixture';
import { usage, wireUsage } from './usage.test-fixture';

describeTaggedConsumerRuntime({
  slug: 'enkrypt',
  label: 'Enkrypt',
  kind: 'enkrypt_usage',
  targetPath: '/api/internal/enkrypt-usage/record',
  record: enkryptRecord,
  message: enkryptMessage,
  admissionReason: 'pool_busy',
  rejectedBodies: [
    { kind: 'unknown_usage', v: 1, record: enkryptRecord },
    { kind: 'exa_usage', v: 1, record: enkryptRecord },
    { ...enkryptMessage, v: 2 },
    { ...enkryptMessage, record: { ...enkryptRecord, id: 'not-a-uuid' } },
  ],
  mixedBodies: [usage, enkryptMessage],
  mixedAcks: ['queue-0', 'queue-1'],
  mixedCalls: [
    { path: '/api/internal/enkrypt-usage/record', body: enkryptRecord, source: 'queue' },
    { path: '/api/internal/usage/record', body: wireUsage, source: 'queue' },
  ],
  sensitiveValues: [
    'unknown_usage',
    enkryptRecord.kiloUserId,
    enkryptRecord.sessionId,
    enkryptRecord.organizationId,
    enkryptRecord.occurredAt,
    usage.metadata.http_user_agent,
  ],
});

it('isolates only explicit non-LLM class quota retries within a mixed batch', async () => {
  let llmLimited = false;
  let status = 429;
  let reason = 'queue_limit';
  let marker: string | undefined = 'non_llm';
  const writer: RequestListener = (request, response) => {
    if (request.url === '/api/internal/usage/record' && !llmLimited) {
      response.end(
        JSON.stringify({
          status: 'recorded',
          result: {
            usageId: usage.core.id,
            createdAt: usage.core.created_at,
            newMicrodollarsUsed: 1,
          },
        })
      );
      return;
    }
    response.statusCode = status;
    if (marker) response.setHeader('x-usage-class-limit', marker);
    response.end(JSON.stringify({ error: 'Usage writer overloaded', reason }));
  };
  await withTaggedConsumerRuntime('class-quota', writer, async ({ deliver }) => {
    for (const [code, rejection, header, expected] of [
      [429, 'queue_limit', 'non_llm', 'ok'],
      [429, 'queue_limit', undefined, 'exception'],
      [429, 'queue_limit', 'unknown', 'exception'],
      [429, 'pool_busy', 'non_llm', 'exception'],
      [429, 'pool_waiting', 'non_llm', 'exception'],
      [429, 'unknown', 'non_llm', 'exception'],
      [503, 'queue_limit', 'non_llm', 'exception'],
    ] as const) {
      status = code;
      reason = rejection;
      marker = header;
      const result = await deliver(usage, enkryptMessage);
      expect(result.outcome).toBe(expected);
      expect(result.explicitAcks).toEqual(['queue-0']);
      expect(result.retryMessages.map(message => message.msgId)).toEqual(['queue-1']);
      if (expected === 'ok') {
        expect(result.retryMessages[0].delaySeconds).toBeGreaterThanOrEqual(1);
        expect(result.retryMessages[0].delaySeconds).toBeLessThanOrEqual(4);
      }
    }
    status = 429;
    llmLimited = true;
    const result = await deliver(enkryptMessage, usage);
    expect(result.outcome).toBe('exception');
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages.map(message => message.msgId).toSorted()).toEqual([
      'queue-0',
      'queue-1',
    ]);
  });
}, 30_000);
