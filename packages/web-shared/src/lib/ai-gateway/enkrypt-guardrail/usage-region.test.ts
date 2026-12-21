jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/drizzle'),
  isUSRegion: jest.fn(() => false),
}));
jest.mock('next/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/server'),
  after: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  USAGE_INGEST_URL: undefined,
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
  APP_URL: 'https://app.example.com',
}));

// The mocked captureException is created here rather than captured from module
// scope (jest.mock is hoisted above const declarations), for the same reason as
// the other suites in this repository.
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

const withOverriddenAppUrl = async (
  run: (record: () => Promise<boolean>, captured: jest.Mock) => Promise<void>
): Promise<void> => {
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/constants', () => ({
    ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
    APP_URL: 'http://app.example.com',
  }));
  try {
    const [{ recordEnkryptUsageInPrimaryRegion }, { captureException }] = await Promise.all([
      import('./usage-primary-region'),
      import('@sentry/nextjs'),
    ]);
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const usageWrite: EnkryptUsageWriteInput = {
      ...usageRecord,
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
    };
    await run(() => recordEnkryptUsageInPrimaryRegion(usageWrite), captureException as jest.Mock);
  } finally {
    jest.dontMock('@kilocode/web-shared/lib/constants');
    jest.resetModules();
  }
};

import { version } from 'uuid';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { isUSRegion } from '@kilocode/web-shared/lib/drizzle';
import {
  enkryptLedgerRows,
  enkryptUsageRecordForNewOrganization,
  organizationMicrodollarsUsed,
} from '@kilocode/web-shared/tests/helpers/enkrypt-usage.helper';
import {
  MICRODOLLARS_PER_ENKRYPT_CREDIT,
  recordEnkryptUsage,
  recordEnkryptUsageBatch,
} from './usage';
import {
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageWriteSchema,
  type EnkryptUsageWriteInput,
} from '@kilocode/usage-contracts';
import { readJsonBody, requestUrlOf } from '@kilocode/web-shared/tests/helpers/request-body.helper';

jest.mock('@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation', () => ({
  reconcileEnkryptCreditsDebit: jest.fn(async () => undefined),
}));
const mockedIsUSRegion = jest.mocked(isUSRegion);
const nativeFetch = globalThis.fetch;
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    INTERNAL_API_SECRET: 'test-internal-secret',
  });
  mockFetch.mockReset();
  globalThis.fetch = mockFetch;
});

afterEach(() => {
  globalThis.fetch = nativeFetch;
  mockedIsUSRegion.mockReturnValue(false);
  jest.restoreAllMocks();
});

describe('recordEnkryptUsage region routing', () => {
  it('writes directly outside a US region', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await recordEnkryptUsage(usageRecord);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('hands the write to the primary region from a US region', async () => {
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockResolvedValue(Response.json({ status: 'recorded' }));
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
    });

    await recordEnkryptUsage(usageRecord);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(requestUrlOf(url)).toBe('https://app.example.com/api/internal/enkrypt-usage/record');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'content-type': 'application/json',
      'x-internal-api-key': 'test-internal-secret',
    });
    expect(readJsonBody(init?.body)).not.toHaveProperty('guardrail');
    const body = EnkryptUsageWriteSchema.parse(readJsonBody(init?.body));
    expect(body).toEqual({
      ...usageRecord,
      guardrail: 'input',
      id: expect.any(String),
      occurredAt: expect.any(String),
    });
    expect(version(body.id)).toBe(7);
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(0);
  });

  it.each(['recorded', 'duplicate'])(
    'treats a %s response echoing the sent usage id as handled without writing locally',
    async status => {
      mockedIsUSRegion.mockReturnValue(true);
      mockFetch.mockImplementation(async (_url, init) =>
        Response.json({
          status,
          usageId: EnkryptUsageWriteSchema.parse(readJsonBody(init?.body)).id,
        })
      );
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      const usageRecord = await enkryptUsageRecordForNewOrganization();

      await recordEnkryptUsage(usageRecord);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
      expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
      expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(0);
    }
  );

  it.each([
    [
      'a transport failure',
      () => mockFetch.mockRejectedValue(new TypeError('fetch failed')),
      'TypeError',
    ],
    [
      'a timeout',
      () => mockFetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError')),
      'TimeoutError',
    ],
    [
      'an unavailable endpoint',
      () => mockFetch.mockResolvedValue(new Response(null, { status: 503 })),
      'http_503',
    ],
    [
      'an authentication rejection',
      () => mockFetch.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 })),
      'http_401',
    ],
    [
      'a malformed response',
      () => mockFetch.mockResolvedValue(Response.json({ status: 'unknown' })),
      'malformed_response',
    ],
    [
      'a response with an unknown field',
      () => mockFetch.mockResolvedValue(Response.json({ status: 'recorded', result: null })),
      'malformed_response',
    ],
    [
      'a response echoing a different usage id',
      () =>
        mockFetch.mockResolvedValue(Response.json({ status: 'recorded', usageId: randomUUID() })),
      'usage_id_mismatch',
    ],
  ])('logs %s without the secret and writes locally once', async (_name, arrange, reason) => {
    mockedIsUSRegion.mockReturnValue(true);
    arrange();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
    });

    await expect(recordEnkryptUsage(usageRecord)).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalledWith(
      '[enkrypt-guardrail] failed to record usage in the primary region; writing locally',
      { usage_id: expect.any(String), reason }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('test-internal-secret');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const handedOff = EnkryptUsageWriteSchema.parse(readJsonBody(mockFetch.mock.calls[0][1]?.body));
    const rows = await enkryptLedgerRows(usageRecord.organizationId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(handedOff.id);
    expect(rows[0].microdollar_usage_id).toBe(usageRecord.microdollarUsageId);
    expect(new Date(rows[0].created_at).toISOString()).toBe(handedOff.occurredAt);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it.each([
    [
      'a failed body cancel on an error response',
      () =>
        new Response(
          new ReadableStream({
            cancel() {
              throw new TypeError('cancel failed with a detail that must not be logged');
            },
          }),
          { status: 503 }
        ),
      '[enkrypt-guardrail] failed to cancel the primary region error response body',
      'TypeError',
      'http_503',
    ],
    [
      'an unparseable success response',
      () => new Response('not json, with a detail that must not be logged', { status: 200 }),
      '[enkrypt-guardrail] failed to parse the primary region response body',
      'SyntaxError',
      'malformed_response',
    ],
    [
      'a success response body that times out while being read',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                new DOMException('timed out with a detail that must not be logged', 'TimeoutError')
              );
            },
          }),
          { status: 200 }
        ),
      '[enkrypt-guardrail] failed to parse the primary region response body',
      'TimeoutError',
      'malformed_response',
    ],
  ])(
    'logs %s and still writes locally once',
    async (_name, response, warning, errorName, reason) => {
      mockedIsUSRegion.mockReturnValue(true);
      mockFetch.mockResolvedValue(response());
      const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      const usageRecord = await enkryptUsageRecordForNewOrganization();

      await expect(recordEnkryptUsage(usageRecord)).resolves.toBeUndefined();

      const handedOff = EnkryptUsageWriteSchema.parse(
        readJsonBody(mockFetch.mock.calls[0][1]?.body)
      );
      expect(consoleWarn).toHaveBeenCalledTimes(2);
      expect(consoleWarn).toHaveBeenCalledWith('usage enqueue unavailable', {
        usageId: handedOff.id,
        usage_kind: 'enkrypt_usage',
        execution_region: expect.any(String),
        kind: 'unavailable',
        reason: 'publisher_not_configured',
      });
      expect(consoleWarn).toHaveBeenCalledWith(warning, {
        usage_id: handedOff.id,
        error_name: errorName,
      });
      expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('must not be logged');
      expect(consoleError).toHaveBeenCalledWith(
        '[enkrypt-guardrail] failed to record usage in the primary region; writing locally',
        { usage_id: handedOff.id, reason }
      );
      const rows = await enkryptLedgerRows(usageRecord.organizationId);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(handedOff.id);
      expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
        7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
      );
    }
  );

  it('hands a multi-record batch off from a US region in one request', async () => {
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockImplementation(async (_url, init) => {
      const batch = EnkryptUsageBatchWriteSchema.parse(readJsonBody(init?.body));
      return Response.json({
        results: batch.records.map(record => ({ status: 'recorded', usageId: record.id })),
      });
    });
    const first = await enkryptUsageRecordForNewOrganization({ microdollarUsageId: randomUUID() });
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };

    await recordEnkryptUsageBatch([first, second]);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url] = mockFetch.mock.calls[0];
    expect(requestUrlOf(url)).toBe('https://app.example.com/api/internal/enkrypt-usage/record');
    expect(await enkryptLedgerRows(first.organizationId)).toEqual([]);
    expect(await organizationMicrodollarsUsed(first.organizationId)).toBe(0);
  });

  it('falls back to single handoffs when an older writer rejects the batch with 400', async () => {
    mockedIsUSRegion.mockReturnValue(true);
    mockFetch.mockImplementation(async (_url, init) => {
      const body = readJsonBody(init?.body);
      if (typeof body === 'object' && body !== null && 'records' in body) {
        return new Response(null, { status: 400 });
      }
      return Response.json({
        status: 'recorded',
        usageId: EnkryptUsageWriteSchema.parse(body).id,
      });
    });
    const first = await enkryptUsageRecordForNewOrganization({ microdollarUsageId: randomUUID() });
    const second = { ...first, microdollarUsageId: randomUUID() };

    await recordEnkryptUsageBatch([first, second]);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    const batch = EnkryptUsageBatchWriteSchema.parse(
      readJsonBody(mockFetch.mock.calls[0][1]?.body)
    );
    const singles = mockFetch.mock.calls
      .slice(1)
      .map(([, init]) => EnkryptUsageWriteSchema.parse(readJsonBody(init?.body)));
    expect(singles.map(({ id, occurredAt }) => ({ id, occurredAt }))).toEqual(
      batch.records.map(({ id, occurredAt }) => ({ id, occurredAt }))
    );
    expect(await enkryptLedgerRows(first.organizationId)).toEqual([]);
  });

  it('requires an https or loopback app endpoint', async () => {
    mockedIsUSRegion.mockReturnValue(true);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    await withOverriddenAppUrl(async (record, captured) => {
      await expect(record()).resolves.toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        '[enkrypt-guardrail] failed to record usage in the primary region; writing locally',
        { usage_id: expect.any(String), reason: 'unsupported_app_url' }
      );
      const calls = captured.mock.calls as Array<[unknown, { tags: Record<string, string> }]>;
      const last = calls[calls.length - 1];
      expect(last?.[1]?.tags).toMatchObject({ reason: 'unsupported_app_url' });
    });
  });
});
