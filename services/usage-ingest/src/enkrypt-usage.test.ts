import { describe, expect, it } from 'vitest';
import { MAX_ENKRYPT_USAGE_BYTES } from './publish-enkrypt-usage';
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
  maxBytes: MAX_ENKRYPT_USAGE_BYTES,
  oversizedBody: () => ({
    ...enkryptRecord,
    sessionId: 'x'.repeat(MAX_ENKRYPT_USAGE_BYTES),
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
