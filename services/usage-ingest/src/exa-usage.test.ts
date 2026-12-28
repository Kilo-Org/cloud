import { describe, expect, it } from 'vitest';
import { handleFetch } from './publish-usage';
import { MAX_EXA_USAGE_BYTES } from './publish-exa-usage';
import { enkryptMessage, enkryptRecord } from './enkrypt-usage.test-fixture';
import { exaMessage, exaRecord } from './exa-usage.test-fixture';
import {
  describeTaggedUsageIngress,
  taggedUsagePublishSecret,
} from './tagged-usage-ingress.test-fixture';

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
