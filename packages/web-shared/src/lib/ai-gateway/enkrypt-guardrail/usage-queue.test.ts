const mockConfig: {
  USAGE_INGEST_URL: string | undefined;
  USAGE_INGEST_PUBLISH_SECRET: string | undefined;
} = {
  USAGE_INGEST_URL: undefined,
  USAGE_INGEST_PUBLISH_SECRET: undefined,
};
jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/drizzle'),
  isUSRegion: jest.fn(() => false),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  get USAGE_INGEST_URL() {
    return mockConfig.USAGE_INGEST_URL;
  },
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
  APP_URL: 'https://app.example.com',
}));
// The real publisher, wrapped so a test can stand in one STS outcome without a token client.
jest.mock('@kilocode/web-shared/lib/ai-gateway/usage-publisher', () => {
  const actual = jest.requireActual<typeof UsagePublisher>(
    '@kilocode/web-shared/lib/ai-gateway/usage-publisher'
  );
  return { ...actual, enqueueEnkryptUsage: jest.fn(actual.enqueueEnkryptUsage) };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation', () => ({
  reconcileEnkryptCreditsDebit: jest.fn(async () => undefined),
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { after } from 'next/server';
import {
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageQueueMessageSchema,
  EnkryptUsageWriteSchema,
} from '@kilocode/usage-contracts';
import { isUSRegion } from '@kilocode/web-shared/lib/drizzle';
import {
  enkryptLedgerRows,
  enkryptUsageRecordForNewOrganization,
} from '@kilocode/web-shared/tests/helpers/enkrypt-usage.helper';
import { recordEnkryptUsage, recordEnkryptUsageBatch } from './usage';
import { readJsonBody, requestUrlOf } from '@kilocode/web-shared/tests/helpers/request-body.helper';
import { enqueueEnkryptUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';
import type * as UsagePublisher from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';

const INGEST_URL = 'https://ingest.example.test/enkrypt-usage';
const HANDOFF_URL = 'https://app.example.com/api/internal/enkrypt-usage/record';
const PUBLISH_SECRET = 'synthetic-usage-ingest-secret';
const DROPPED = '[enkrypt-guardrail] usage queue publication failed; record dropped';
const BATCH_DROPPED = '[enkrypt-guardrail] usage batch queue publication failed; records dropped';
const mockedAfter = jest.mocked(after);
const mockedIsUSRegion = jest.mocked(isUSRegion);
const nativeFetch = globalThis.fetch;
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;

function enableQueue(overrides: Partial<typeof mockConfig> = {}) {
  Object.assign(mockConfig, {
    USAGE_INGEST_URL: 'https://ingest.example.test/usage',
    USAGE_INGEST_PUBLISH_SECRET: PUBLISH_SECRET,
    ...overrides,
  });
  process.env.USAGE_INGEST_PUBLISH_SECRET = mockConfig.USAGE_INGEST_PUBLISH_SECRET;
}

function callsTo(url: string) {
  return mockFetch.mock.calls.filter(([target]) => requestUrlOf(target) === url);
}

function publishedBodies() {
  return callsTo(INGEST_URL).map(([, init]) => readJsonBody(init?.body));
}

function droppedLogs() {
  return jest.mocked(console.error).mock.calls.filter(([message]) => message === DROPPED);
}

function droppedBatchLogs() {
  return jest.mocked(console.error).mock.calls.filter(([message]) => message === BATCH_DROPPED);
}

const regions = [
  ['Frankfurt', false],
  ['SFO', true],
] as const;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    INTERNAL_API_SECRET: 'test-internal-secret',
  });
  enableQueue();
  mockFetch.mockReset();
  mockedAfter.mockReset();
  globalThis.fetch = mockFetch;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = nativeFetch;
  mockedIsUSRegion.mockReturnValue(false);
  jest.restoreAllMocks();
});

describe('recordEnkryptUsage when the publisher is not configured', () => {
  it('writes locally in Frankfurt and publishes nothing', async () => {
    enableQueue({ USAGE_INGEST_URL: undefined });
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await recordEnkryptUsage(usageRecord);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
  });

  it('hands off from SFO and publishes nothing', async () => {
    enableQueue({ USAGE_INGEST_URL: undefined });
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockResolvedValue(Response.json({ status: 'recorded' }));

    await recordEnkryptUsage(await enkryptUsageRecordForNewOrganization());

    expect(callsTo(HANDOFF_URL)).toHaveLength(1);
    expect(callsTo(INGEST_URL)).toEqual([]);
  });
});

describe('recordEnkryptUsage through the usage queue', () => {
  it.each(regions)(
    'publishes the bare write once from %s and neither hands off nor writes locally',
    async (_region, us) => {
      enableQueue();
      mockedIsUSRegion.mockReturnValue(us);
      mockFetch.mockImplementation(async () => new Response(null, { status: 202 }));
      const usageRecord = await enkryptUsageRecordForNewOrganization();
      const before = new Date().toISOString();

      await expect(recordEnkryptUsage(usageRecord)).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockedAfter).toHaveBeenCalledTimes(1);
      const [[, init]] = callsTo(INGEST_URL);
      expect(init).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: `Bearer ${PUBLISH_SECRET}` },
      });
      const [body] = publishedBodies();
      const published = EnkryptUsageWriteSchema.parse(body);
      expect(body).toEqual({
        ...usageRecord,
        id: published.id,
        occurredAt: published.occurredAt,
      });
      expect(published.occurredAt >= before).toBe(true);
      expect(EnkryptUsageQueueMessageSchema.safeParse(body).success).toBe(false);
      expect(
        EnkryptUsageQueueMessageSchema.parse({ kind: 'enkrypt_usage', v: 1, record: body })
      ).toEqual({ kind: 'enkrypt_usage', v: 1, record: published });
      expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
      expect(droppedLogs()).toEqual([]);
    }
  );

  it('publishes the client model id without NUL bytes and capped to the dictionary length', async () => {
    enableQueue();
    mockFetch.mockImplementation(async () => new Response(null, { status: 202 }));
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel: `vendor/\0model-${'x'.repeat(20_000)}`,
    });

    await recordEnkryptUsage(usageRecord);

    const [body] = publishedBodies();
    const published = EnkryptUsageWriteSchema.parse(body);
    expect(published.requestedModel).toBe(`vendor/model-${'x'.repeat(243)}`);
    expect(published.requestedModel).toHaveLength(256);
    expect(JSON.stringify(body).length).toBeLessThan(8_192);
  });

  it('publishes no model when the client model id is only NUL bytes', async () => {
    enableQueue();
    mockFetch.mockImplementation(async () => new Response(null, { status: 202 }));

    await recordEnkryptUsage(await enkryptUsageRecordForNewOrganization({ requestedModel: '\0' }));

    const [body] = publishedBodies();
    expect(EnkryptUsageWriteSchema.parse(body)).not.toHaveProperty('requestedModel');
  });

  it.each(regions)(
    'drops the write from %s after a failed send, with one bounded log line',
    async (_region, us) => {
      enableQueue();
      mockedIsUSRegion.mockReturnValue(us);
      mockFetch.mockImplementation(async () => new Response(null, { status: 400 }));
      const usageRecord = await enkryptUsageRecordForNewOrganization();

      await expect(recordEnkryptUsage(usageRecord)).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(callsTo(HANDOFF_URL)).toEqual([]);
      expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
      const [published] = publishedBodies();
      expect(droppedLogs()).toEqual([
        [DROPPED, { usage_id: EnkryptUsageWriteSchema.parse(published).id, reason: 'http_400' }],
      ]);
    }
  );

  it('drops the write with the bounded line when the publisher rejects unexpectedly', async () => {
    enableQueue();
    mockFetch.mockImplementation(async () => new Response(null, { status: 400 }));
    jest.mocked(console.warn).mockImplementation(message => {
      if (message === 'usage enqueue unavailable')
        throw new RangeError('synthetic log sink failure');
    });
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await expect(recordEnkryptUsage(usageRecord)).resolves.toBeUndefined();

    expect(callsTo(INGEST_URL)).toHaveLength(1);
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
    const [published] = publishedBodies();
    expect(droppedLogs()).toEqual([
      [
        DROPPED,
        {
          usage_id: EnkryptUsageWriteSchema.parse(published).id,
          reason: 'unexpected_rejection',
          error_name: 'RangeError',
        },
      ],
    ]);
  });

  it('retries a transport failure with the same body, then drops it without a direct write', async () => {
    enableQueue();
    mockFetch.mockRejectedValue(new TypeError(`fetch failed ${INGEST_URL}`));
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    jest.spyOn(Math, 'random').mockReturnValue(0);

    await recordEnkryptUsage(usageRecord);

    const bodies = callsTo(INGEST_URL).map(([, init]) => init?.body);
    expect(bodies).toHaveLength(4);
    expect(new Set(bodies).size).toBe(1);
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
    expect(droppedLogs()).toHaveLength(1);
    expect(JSON.stringify(jest.mocked(console.error).mock.calls)).not.toContain(PUBLISH_SECRET);
    expect(JSON.stringify(droppedLogs())).not.toContain(usageRecord.kiloUserId);
  });

  it.each([
    ['no usage-ingest URL', { USAGE_INGEST_URL: undefined }],
    ['no publish secret', { USAGE_INGEST_PUBLISH_SECRET: undefined }],
    ['a scheme-less URL', { USAGE_INGEST_URL: 'ingest.example.test/usage' }],
    ['a URL not ending in /usage', { USAGE_INGEST_URL: 'https://ingest.example.test/proxy/usage' }],
    ['a URL with a query', { USAGE_INGEST_URL: 'https://ingest.example.test/usage?env=staging' }],
  ])('writes locally when the publisher has %s', async (_label, overrides) => {
    enableQueue(overrides);
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await recordEnkryptUsage(usageRecord);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
    expect(droppedLogs()).toEqual([]);
  });

  it('hands off from SFO when the publisher is not configured', async () => {
    enableQueue({ USAGE_INGEST_URL: undefined });
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockResolvedValue(Response.json({ status: 'recorded' }));

    await recordEnkryptUsage(await enkryptUsageRecordForNewOrganization());

    expect(callsTo(HANDOFF_URL)).toHaveLength(1);
    expect(callsTo(INGEST_URL)).toEqual([]);
  });
});

describe('recordEnkryptUsageBatch through the usage queue', () => {
  it('publishes a multi-record request in one queue publication', async () => {
    enableQueue();
    mockFetch.mockImplementation(async () => new Response(null, { status: 202 }));
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: crypto.randomUUID(), creditsCost: 5 };
    const before = new Date().toISOString();

    await expect(recordEnkryptUsageBatch([first, second])).resolves.toBeUndefined();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockedAfter).toHaveBeenCalledTimes(1);
    const [body] = publishedBodies();
    const parsed = EnkryptUsageBatchWriteSchema.parse(body);
    expect(parsed.records).toHaveLength(2);
    expect(new Set(parsed.records.map(record => record.id)).size).toBe(2);
    expect(parsed.records.every(record => record.occurredAt >= before)).toBe(true);
    expect(await enkryptLedgerRows(first.organizationId)).toEqual([]);
    expect(droppedLogs()).toEqual([]);
  });

  it.each([400, 413])(
    'falls back to single writes with the batch ids when an older ingress rejects the batch with %s',
    async status => {
      enableQueue();
      mockFetch.mockImplementation(async (_url, init) => {
        const body = readJsonBody(init?.body);
        return new Response(null, {
          status: typeof body === 'object' && body !== null && 'records' in body ? status : 202,
        });
      });
      const first = await enkryptUsageRecordForNewOrganization();
      const second = { ...first, microdollarUsageId: crypto.randomUUID() };

      await recordEnkryptUsageBatch([first, second]);

      expect(mockFetch).toHaveBeenCalledTimes(3);
      const bodies = publishedBodies();
      const batch = EnkryptUsageBatchWriteSchema.parse(bodies[0]);
      const singles = bodies.slice(1).map(body => EnkryptUsageWriteSchema.parse(body));
      expect(singles.map(({ id, occurredAt }) => ({ id, occurredAt }))).toEqual(
        batch.records.map(({ id, occurredAt }) => ({ id, occurredAt }))
      );
      expect(await enkryptLedgerRows(first.organizationId)).toEqual([]);
    }
  );

  it.each(regions)(
    'drops a batch without fallback writes after a non-400 queue failure in %s',
    async (_region, us) => {
      enableQueue();
      mockedIsUSRegion.mockReturnValue(us);
      mockFetch.mockImplementation(async () => new Response(null, { status: 500 }));
      const first = await enkryptUsageRecordForNewOrganization();
      const second = { ...first, microdollarUsageId: crypto.randomUUID() };
      jest.spyOn(Math, 'random').mockReturnValue(0);

      await recordEnkryptUsageBatch([first, second]);

      const bodies = publishedBodies();
      expect(bodies).toHaveLength(4);
      expect(bodies.every(body => EnkryptUsageBatchWriteSchema.safeParse(body).success)).toBe(true);
      expect(callsTo(HANDOFF_URL)).toEqual([]);
      expect(await enkryptLedgerRows(first.organizationId)).toEqual([]);
      expect(droppedBatchLogs()).toHaveLength(1);
      expect(droppedLogs()).toEqual([]);
    }
  );
});

describe('recordEnkryptUsage with an STS publisher', () => {
  it.each(['sts_token_denied', 'sts_token_unavailable'] as const)(
    'writes locally in Frankfurt when no request was launched (%s)',
    async reason => {
      enableQueue();
      jest.mocked(enqueueEnkryptUsage).mockResolvedValueOnce({ kind: 'not_sent', reason });
      const usageRecord = await enkryptUsageRecordForNewOrganization();

      await recordEnkryptUsage(usageRecord);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
      expect(droppedLogs()).toEqual([]);
    }
  );

  it('hands off from SFO when no request was launched', async () => {
    enableQueue();
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockResolvedValue(Response.json({ status: 'recorded' }));
    jest
      .mocked(enqueueEnkryptUsage)
      .mockResolvedValueOnce({ kind: 'not_sent', reason: 'sts_token_unavailable' });

    await recordEnkryptUsage(await enkryptUsageRecordForNewOrganization());

    expect(callsTo(HANDOFF_URL)).toHaveLength(1);
    expect(callsTo(INGEST_URL)).toEqual([]);
    expect(droppedLogs()).toEqual([]);
  });

  it.each(regions)(
    'drops the write from %s after a launched send whose later token failed',
    async (_region, us) => {
      enableQueue();
      mockedIsUSRegion.mockReturnValue(us);
      // What the publisher answers once a request was launched (usage-publisher-sts.test.ts).
      jest
        .mocked(enqueueEnkryptUsage)
        .mockResolvedValueOnce({ kind: 'unavailable', reason: 'sts_token_unavailable' });
      const usageRecord = await enkryptUsageRecordForNewOrganization();

      await recordEnkryptUsage(usageRecord);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
      expect(droppedLogs()).toEqual([
        [DROPPED, { usage_id: expect.any(String), reason: 'sts_token_unavailable' }],
      ]);
    }
  );
});
