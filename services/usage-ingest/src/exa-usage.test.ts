import { afterEach, describe, expect, it, vi } from 'vitest';
import { KILO_WEB_ORIGIN } from '@kilocode/worker-utils';
import worker from './index';
import { handleFetch } from './publish-usage';
import { MAX_EXA_USAGE_BYTES } from './publish-exa-usage';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import {
  describeTaggedUsageIngress,
  taggedUsagePublishSecret,
} from './tagged-usage-ingress.test-fixture';
import { STS_STAND_IN_BROKER_KEY } from './sts-stand-in.test-fixture';
import { writerTokenBinding } from './writer-credential.test-fixture';

const ingress = describeTaggedUsageIngress({
  path: '/exa-usage',
  kind: 'exa_usage',
  record: exaRecord,
  message: exaMessage,
  maxBytes: MAX_EXA_USAGE_BYTES,
  oversizedBody: () => ({ ...exaRecord, type: 'x'.repeat(MAX_EXA_USAGE_BYTES) }),
  leakValue: exaRecord.userId,
  rejectedBodies: [
    ['an Enkrypt usage body', enkryptRecord],
    ['an already tagged envelope', exaMessage],
    ['an Enkrypt envelope', enkryptMessage],
    [
      'a non-RFC UUID organization',
      { ...exaRecord, organizationId: '4f4f4f4f-4f4f-4f4f-4f4f-4f4f4f4f4f4f' },
    ],
    ['an unknown key', { ...exaRecord, extra: exaRecord.userId }],
  ],
  sensitiveValues: [
    exaRecord.userId,
    exaRecord.organizationId,
    exaRecord.occurredAt,
    exaRecord.featureId,
    exaRecord.type,
  ],
});

describe('/exa-usage ingress specifics', () => {
  it('enqueues a personal record with a null organization', async () => {
    const { featureId: _featureId, type: _type, ...rest } = exaRecord;
    const record = { ...rest, organizationId: null, chargedToBalance: false };
    const response = await handleFetch(
      ingress.post('/exa-usage', JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send).toHaveBeenCalledExactlyOnceWith(
      { kind: 'exa_usage', v: 1, record },
      { contentType: 'json' }
    );
  });

  it('names only top-level schema fields in a rejection', async () => {
    const response = await handleFetch(
      ingress.post(
        '/exa-usage',
        JSON.stringify({
          ...exaRecord,
          organizationId: 'org-1',
          path: '/secret',
          [taggedUsagePublishSecret]: 1,
        }),
        `Bearer ${taggedUsagePublishSecret}`
      ),
      ingress.env()
    );
    expect(response.status).toBe(400);
    expect(ingress.logs()[0].issues).toEqual([
      { code: 'invalid_format', path: ['organizationId'] },
      { code: 'invalid_value', path: ['path'] },
      { code: 'unrecognized_keys', path: [] },
    ]);
    ingress.expectNoRecordValues();
  });
});

const TRACE_ID = '11111111111111111111111111111111';
const PARENT_ID = '2222222222222222';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'kilo=test';
const EXA_WRITER_URL = `${KILO_WEB_ORIGIN}/api/internal/exa-usage/record`;

function traceRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://example.test${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${taggedUsagePublishSecret}`, ...headers },
    body: JSON.stringify(body),
  });
}

function consumerEnv() {
  return ingress.env({
    STS_ENVIRONMENT: 'production',
    STS_BROKER_CALLER_HMAC_KEY: STS_STAND_IN_BROKER_KEY,
    STS: writerTokenBinding(),
    USAGE_WRITER_URL: `${KILO_WEB_ORIGIN}/api/internal/usage/record`,
  });
}

function queueBatch(body: unknown) {
  return {
    queue: 'usage-ingest-enkrypt',
    messages: [
      {
        id: 'queue-1',
        timestamp: new Date(),
        attempts: 1,
        body,
        ack: vi.fn(),
        retry: vi.fn(),
      },
    ],
    ackAll: vi.fn(),
    retryAll: vi.fn(),
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
  } as unknown as MessageBatch<unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('/exa-usage ingress trace context', () => {
  it('propagates trace context from ingress to consumer and writer', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ status: 'recorded', usageId: exaRecord.id }));
    vi.stubGlobal('fetch', fetch);
    ingress.send = vi.fn().mockResolvedValue(undefined);

    const response = await handleFetch(
      traceRequest('/exa-usage', exaRecord, {
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    const envelope = ingress.send.mock.calls[0][0];
    expect(envelope).toEqual({
      ...exaMessage,
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    expect(ingress.logs()).toEqual([
      expect.objectContaining({
        event: 'usage_ingest_enqueue_start',
        trace_id: TRACE_ID,
      }),
      expect.objectContaining({ event: 'usage_ingest_enqueue', trace_id: TRACE_ID }),
    ]);

    await worker.queue(queueBatch(envelope), consumerEnv());

    expect(fetch.mock.calls[0][0]).toBe(EXA_WRITER_URL);
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
    const written = JSON.parse(init?.body as string);
    expect(written).toEqual(exaRecord);
    expect(written).not.toHaveProperty('trace_context');
    const logs = ingress.logs();
    expect(
      logs.find(log => log.event === 'usage_ingest_handler_entry' && log.usage_id === exaRecord.id)
    ).toMatchObject({ trace_id: TRACE_ID });
    expect(
      logs.find(log => log.event === 'usage_ingest_processing' && log.usage_id === exaRecord.id)
    ).toMatchObject({ trace_id: TRACE_ID });
  });

  it('drops a malformed traceparent without rejecting the request', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ status: 'recorded', usageId: exaRecord.id }));
    vi.stubGlobal('fetch', fetch);
    ingress.send = vi.fn().mockResolvedValue(undefined);

    const response = await handleFetch(
      traceRequest('/exa-usage', exaRecord, {
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    const envelope = ingress.send.mock.calls[0][0];
    expect(envelope).toEqual(exaMessage);
    for (const log of ingress.logs()) expect(log).not.toHaveProperty('trace_id');

    await worker.queue(queueBatch(envelope), consumerEnv());

    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).not.toHaveProperty('traceparent');
    expect(init?.headers).not.toHaveProperty('tracestate');
    for (const log of ingress.logs()) expect(log).not.toHaveProperty('trace_id');
  });

  it('drops only a malformed tracestate while keeping a valid traceparent', async () => {
    ingress.send = vi.fn().mockResolvedValue(undefined);
    const response = await handleFetch(
      traceRequest('/exa-usage', exaRecord, {
        traceparent: TRACEPARENT,
        tracestate: 'k'.repeat(513),
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send.mock.calls[0][0]).toEqual({
      ...exaMessage,
      trace_context: { traceparent: TRACEPARENT },
    });
  });
});

describe('other ingress paths with Exa bodies', () => {
  it.each([
    ['/usage', 'an Exa record', exaRecord],
    ['/usage', 'an Exa envelope', exaMessage],
    ['/enkrypt-usage', 'an Exa record', exaRecord],
    ['/enkrypt-usage', 'an Exa envelope', exaMessage],
  ])('%s returns 400 for %s', async (path, _label, body) => {
    const response = await handleFetch(
      ingress.post(path, JSON.stringify(body), `Bearer ${taggedUsagePublishSecret}`),
      ingress.env()
    );
    expect(response.status).toBe(400);
    expect(ingress.send).not.toHaveBeenCalled();
  });
});
