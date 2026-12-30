import { describe, expect, it } from 'vitest';
import { MAX_ENKRYPT_USAGE_BATCH_BYTES } from './publish-enkrypt-usage';
import { handleFetch } from './publish-usage';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import {
  describeTaggedUsageIngress,
  taggedUsagePublishSecret,
} from './tagged-usage-ingress.test-fixture';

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

  it('attaches batch trace context and logs trace_id for a valid trace', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    const tracestate = 'kilo=test';
    const second = {
      ...enkryptRecord,
      id: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
      microdollarUsageId: '2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809',
    };
    const response = await handleFetch(
      ingress.post(
        '/enkrypt-usage',
        JSON.stringify({ records: [enkryptRecord, second] }),
        `Bearer ${taggedUsagePublishSecret}`,
        'POST',
        { traceparent, tracestate }
      ),
      ingress.env()
    );
    expect(response.status).toBe(202);
    expect(ingress.send).toHaveBeenCalledExactlyOnceWith(
      {
        kind: 'enkrypt_usage_batch',
        v: 1,
        record: { records: [enkryptRecord, second] },
        trace_context: { traceparent, tracestate },
      },
      { contentType: 'json' }
    );
    expect(ingress.logs()[0]).toMatchObject({ trace_id: traceId });
    expect(ingress.logs()[1]).toMatchObject({ trace_id: traceId });
    expect(JSON.stringify(ingress.logs())).not.toContain(traceparent);
    expect(JSON.stringify(ingress.logs())).not.toContain(tracestate);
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
