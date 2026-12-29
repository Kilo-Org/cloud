import { afterEach, describe, expect, it, vi } from 'vitest';
import { KILO_WEB_ORIGIN } from '@kilocode/worker-utils';
import worker from './index';
import { MAX_ENKRYPT_USAGE_BATCH_BYTES } from './publish-enkrypt-usage';
import { handleFetch } from './publish-usage';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import {
  describeTaggedUsageIngress,
  taggedUsagePublishSecret,
} from './tagged-usage-ingress.test-fixture';
import { STS_STAND_IN_BROKER_KEY } from './sts-stand-in.test-fixture';
import { writerTokenBinding } from './writer-credential.test-fixture';

const ingress = describeTaggedUsageIngress({
  path: '/enkrypt-usage',
  kind: 'enkrypt_usage',
  record: enkryptRecord,
  message: enkryptMessage,
  maxBytes: MAX_ENKRYPT_USAGE_BATCH_BYTES,
  oversizedBody: () => ({
    ...enkryptRecord,
    sessionId: 'x'.repeat(MAX_ENKRYPT_USAGE_BATCH_BYTES),
  }),
  leakValue: enkryptRecord.kiloUserId,
  rejectedBodies: [
    ['an Exa usage body', exaRecord],
    ['an already tagged envelope', enkryptMessage],
    ['an Exa envelope', exaMessage],
    ['a non-GUID organization', { ...enkryptRecord, organizationId: 'org-1' }],
    ['an unknown key', { ...enkryptRecord, extra: enkryptRecord.kiloUserId }],
  ],
  sensitiveValues: [
    enkryptRecord.kiloUserId,
    enkryptRecord.sessionId,
    enkryptRecord.organizationId,
  ],
});

describe('/enkrypt-usage ingress specifics', () => {
  it('enqueues a batch payload as one bounded batch envelope', async () => {
    const second = {
      ...enkryptRecord,
      id: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
      microdollarUsageId: '2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809',
    };
    const response = await handleFetch(
      ingress.post(
        '/enkrypt-usage',
        JSON.stringify({ records: [enkryptRecord, second] }),
        `Bearer ${taggedUsagePublishSecret}`
      ),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send).toHaveBeenCalledExactlyOnceWith(
      { kind: 'enkrypt_usage_batch', v: 1, record: { records: [enkryptRecord, second] } },
      { contentType: 'json' }
    );
  });

  it('rejects a batch over the maximum number of records', async () => {
    const response = await handleFetch(
      ingress.post(
        '/enkrypt-usage',
        JSON.stringify({ records: Array.from({ length: 33 }, () => enkryptRecord) }),
        `Bearer ${taggedUsagePublishSecret}`
      ),
      ingress.env()
    );
    expect(response.status).toBe(400);
    expect(ingress.send).not.toHaveBeenCalled();
  });

  it('accepts a GUID organization id that is not an RFC UUID', async () => {
    const record = { ...enkryptRecord, organizationId: '9b2d7c4e-1f3a-0b5c-0d6e-7f8a9b0c1d2e' };
    const response = await handleFetch(
      ingress.post('/enkrypt-usage', JSON.stringify(record), `Bearer ${taggedUsagePublishSecret}`),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send).toHaveBeenCalledExactlyOnceWith(
      { kind: 'enkrypt_usage', v: 1, record },
      { contentType: 'json' }
    );
  });

  it('fills the input guardrail default for a record that omits it', async () => {
    const { guardrail: _omitted, ...inputRecord } = enkryptRecord;
    const response = await handleFetch(
      ingress.post(
        '/enkrypt-usage',
        JSON.stringify(inputRecord),
        `Bearer ${taggedUsagePublishSecret}`
      ),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send).toHaveBeenCalledExactlyOnceWith(enkryptMessage, { contentType: 'json' });
  });

  it('names only schema-owned fields in a rejection', async () => {
    const response = await handleFetch(
      ingress.post(
        '/enkrypt-usage',
        JSON.stringify({ ...enkryptRecord, organizationId: 'org-1', detectorsFired: ['x'] }),
        `Bearer ${taggedUsagePublishSecret}`
      ),
      ingress.env()
    );
    expect(response.status).toBe(400);
    expect(ingress.logs()[0].issues).toEqual([
      { code: 'invalid_format', path: ['organizationId'] },
      { code: 'invalid_value', path: ['detectorsFired', '[redacted]'] },
    ]);
  });
});

const TRACE_ID = '11111111111111111111111111111111';
const PARENT_ID = '2222222222222222';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_ID}-01`;
const TRACESTATE = 'kilo=test';
const ENKRYPT_WRITER_URL = `${KILO_WEB_ORIGIN}/api/internal/enkrypt-usage/record`;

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

describe('/enkrypt-usage ingress trace context', () => {
  it('propagates trace context from ingress to consumer and writer', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    vi.stubGlobal('fetch', fetch);
    ingress.send = vi.fn().mockResolvedValue(undefined);

    const response = await handleFetch(
      traceRequest('/enkrypt-usage', enkryptRecord, {
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    const envelope = ingress.send.mock.calls[0][0];
    expect(envelope).toEqual({
      ...enkryptMessage,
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

    expect(fetch.mock.calls[0][0]).toBe(ENKRYPT_WRITER_URL);
    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
    const written = JSON.parse(init?.body as string);
    expect(written).toEqual(enkryptRecord);
    expect(written).not.toHaveProperty('trace_context');
    const logs = ingress.logs();
    expect(
      logs.find(
        log => log.event === 'usage_ingest_handler_entry' && log.usage_id === enkryptRecord.id
      )
    ).toMatchObject({ trace_id: TRACE_ID });
    expect(
      logs.find(log => log.event === 'usage_ingest_processing' && log.usage_id === enkryptRecord.id)
    ).toMatchObject({ trace_id: TRACE_ID });
  });

  it('propagates ingress trace context for a batch envelope', async () => {
    const second = {
      ...enkryptRecord,
      id: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
      microdollarUsageId: '2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809',
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json({
        results: [
          { status: 'recorded', usageId: enkryptRecord.id },
          { status: 'duplicate', usageId: second.id },
        ],
      })
    );
    vi.stubGlobal('fetch', fetch);
    ingress.send = vi.fn().mockResolvedValue(undefined);

    const response = await handleFetch(
      traceRequest(
        '/enkrypt-usage',
        { records: [enkryptRecord, second] },
        { traceparent: TRACEPARENT, tracestate: TRACESTATE }
      ),
      ingress.env()
    );
    expect(response.status).toBe(202);
    const envelope = ingress.send.mock.calls[0][0];
    expect(envelope).toEqual({
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [enkryptRecord, second] },
      trace_context: { traceparent: TRACEPARENT, tracestate: TRACESTATE },
    });
    expect(ingress.logs().find(log => log.event === 'usage_ingest_enqueue_start')).toMatchObject({
      trace_id: TRACE_ID,
    });

    await worker.queue(queueBatch(envelope), consumerEnv());

    const [, init] = fetch.mock.calls[0];
    expect(init?.headers).toMatchObject({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
    expect(JSON.parse(init?.body as string)).toEqual({ records: [enkryptRecord, second] });
    const logs = ingress.logs();
    expect(logs.filter(log => log.event === 'usage_ingest_handler_entry')).toEqual([
      expect.objectContaining({ trace_id: TRACE_ID }),
    ]);
    expect(logs.filter(log => log.event === 'usage_ingest_processing')).toEqual([
      expect.objectContaining({ usage_id: enkryptRecord.id, trace_id: TRACE_ID }),
    ]);
  });

  it('drops a malformed traceparent without rejecting the request', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ status: 'recorded', usageId: enkryptRecord.id }));
    vi.stubGlobal('fetch', fetch);
    ingress.send = vi.fn().mockResolvedValue(undefined);

    const response = await handleFetch(
      traceRequest('/enkrypt-usage', enkryptRecord, {
        traceparent: `ff-${TRACE_ID}-${PARENT_ID}-01`,
        tracestate: TRACESTATE,
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    const envelope = ingress.send.mock.calls[0][0];
    expect(envelope).toEqual(enkryptMessage);
    expect(envelope).not.toHaveProperty('trace_context');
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
      traceRequest('/enkrypt-usage', enkryptRecord, {
        traceparent: TRACEPARENT,
        tracestate: 'k'.repeat(513),
      }),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send.mock.calls[0][0]).toEqual({
      ...enkryptMessage,
      trace_context: { traceparent: TRACEPARENT },
    });
  });
});

describe('/usage ingress with Enkrypt bodies', () => {
  it.each([
    ['an Enkrypt record', enkryptRecord],
    ['an Enkrypt envelope', enkryptMessage],
  ])('returns 400 for %s', async (_label, body) => {
    const response = await handleFetch(
      ingress.post('/usage', JSON.stringify(body), `Bearer ${taggedUsagePublishSecret}`),
      ingress.env()
    );
    expect(response.status).toBe(400);
    expect(ingress.send).not.toHaveBeenCalled();
  });
});
