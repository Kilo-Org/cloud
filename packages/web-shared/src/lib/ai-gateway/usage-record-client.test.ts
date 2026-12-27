// Do not import `jest` from '@jest/globals' in this file. Doing so shadows the
// global `jest` that the SWC transform needs in order to hoist these
// `jest.mock` calls, and the mocks then silently fail to apply. The rest of the
// repository follows the same convention: import the assertion helpers only.
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
  APP_URL: 'https://app.example.com',
}));

// A test that needs a different APP_URL loads the module again under
// jest.resetModules() with a doMock factory, because the static import above is
// bound to the factory-mocked constants value registered at the top of this file.
const withOverriddenAppUrl = async <T>(
  run: (record: (payload: UsageRecordRequest) => Promise<unknown>) => T
): Promise<T> => {
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/constants', () => ({
    ...jest.requireActual<object>('@kilocode/web-shared/lib/constants'),
    APP_URL: 'http://app.example.com',
  }));
  try {
    const client = await import('./usage-record-client');
    return await run(client.recordUsageInPrimaryRegion);
  } finally {
    jest.dontMock('@kilocode/web-shared/lib/constants');
    jest.resetModules();
  }
};

// The mock function is created inside the factory rather than captured from
// module scope: jest.mock is hoisted above const declarations, so referencing an
// outer const here throws "Cannot access before initialization" and silently
// leaves the real module in place. Retrieve it with jest.requireMock instead.
jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<object>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type * as SentryNextjs from '@sentry/nextjs';

import {
  ATTEMPT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  recordUsageInPrimaryRegion,
} from './usage-record-client';
import { postUsageRegionHandoff, prepareUsageRegionHandoff } from './usage-region-handoff';
import type { UsageRecordRequest } from '@kilocode/usage-contracts';

const mockedCaptureException = jest.requireMock<typeof SentryNextjs>('@sentry/nextjs')
  .captureException as unknown as jest.Mock;

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

// Deliberately not faking timers or stubbing setTimeout here. The shared Jest
// worker setup opens a real pg pool, and pg-pool arms its connection timeout with
// setTimeout — a global stub that invokes callbacks synchronously fires that
// timeout immediately and closes the client. The client's real backoff is a few
// hundred milliseconds, which is cheap enough to just wait out.

const usageId = '0198f0b4-3f2a-7c3d-9e51-2f6b8c1d4a70';

const payload = {
  core: { id: usageId },
  metadata: {},
  prior_microdollar_usage: 0,
  posthog_distinct_id: null,
} as unknown as UsageRecordRequest;

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const recorded = {
  status: 'recorded',
  result: {
    usageId,
    createdAt: '2026-08-05T10:11:12.945Z',
    newMicrodollarsUsed: 42,
  },
};

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    INTERNAL_API_SECRET: 'test-internal-secret',
  });
  mockFetch.mockReset();
  mockedCaptureException.mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('recordUsageInPrimaryRegion', () => {
  test('requires an https or loopback app endpoint', async () => {
    await withOverriddenAppUrl(async record => {
      const outcome = await record(payload);
      expect(outcome).toEqual({ kind: 'unavailable', reason: 'unsupported_app_url' });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  test('posts to the Frankfurt endpoint with the internal secret', async () => {
    mockFetch.mockResolvedValue(jsonResponse(recorded));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'ok', result: recorded.result });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe('https://app.example.com/api/internal/usage/record');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string).metadata).toMatchObject({
      http_x_vercel_ip_latitude: null,
      http_x_vercel_ip_longitude: null,
      has_middle_out_transform: null,
      upstream_id: null,
      moderation_latency: null,
    });
    expect((init.headers as Record<string, string>)['x-usage-write-source']).toBe('region_handoff');
    expect((init.headers as Record<string, string>)['x-internal-api-key']).toBe(
      'test-internal-secret'
    );
  });

  test('never follows a redirect, because the credential is for this origin only', async () => {
    mockFetch.mockResolvedValue(jsonResponse(recorded));

    await recordUsageInPrimaryRegion(payload);

    const [, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(init.redirect).toBe('error');
    expect(init.cache).toBe('no-store');
  });

  test('treats a duplicate as success so a redelivered write is not reported as lost', async () => {
    const result = { ...recorded.result, newMicrodollarsUsed: null };
    mockFetch.mockResolvedValue(jsonResponse({ status: 'duplicate', result }));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'ok', result });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test.each(['recorded', 'duplicate'])(
    'falls back without retrying when a %s response names another usage id',
    async status => {
      mockFetch.mockResolvedValue(
        jsonResponse({
          status,
          result: { ...recorded.result, usageId: '0198f0b4-3f2a-7c3d-9e51-2f6b8c1d4a71' },
        })
      );

      const outcome = await recordUsageInPrimaryRegion(payload);

      expect(outcome).toEqual({ kind: 'unavailable', reason: 'mismatched_usage_id' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockedCaptureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          tags: { source: 'recordUsageInPrimaryRegion', reason: 'mismatched_usage_id' },
          extra: { usageId },
        })
      );
    }
  );

  test('propagates a deliberate not_recorded outcome without retrying', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ status: 'not_recorded', result: null }));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'ok', result: null });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // These are direct handoff retries, not permission to bypass queue publication.
  test.each([429, 502, 503])('retries a %i refusal and succeeds', async status => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ error: 'boom' }, status))
      .mockResolvedValueOnce(jsonResponse(recorded));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome.kind).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // The handler may have committed before failing to respond.
  test.each([500, 504])('does not retry an ambiguous %i', async status => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'boom' }, status));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: `http_${status}` });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('never retries a timeout, because the write may still be in flight', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    mockFetch.mockRejectedValue(timeout);

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'TimeoutError' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('never retries a DOMException timeout', async () => {
    mockFetch.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'TimeoutError' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('keeps the attempt timeout above the observed p95 and below maxDuration', () => {
    expect(ATTEMPT_TIMEOUT_MS).toBeGreaterThan(50_000);
    expect(ATTEMPT_TIMEOUT_MS).toBeLessThan(150_000);
  });

  test('retries a network failure and succeeds', async () => {
    mockFetch
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce(jsonResponse(recorded));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome.kind).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test.each([
    { status: 429, retryable: true },
    { status: 503, retryable: true },
    { status: 400, retryable: false },
    { status: 500, retryable: false },
  ])(
    'cancels the unused response body on a $status handoff response',
    async ({ status, retryable }) => {
      const cancel = jest.fn().mockRejectedValue(new Error('cancel failed'));
      const errorResponse = { ...jsonResponse({ error: 'boom' }, status), body: { cancel } };
      mockFetch.mockResolvedValueOnce(errorResponse);
      if (retryable) mockFetch.mockResolvedValueOnce(jsonResponse(recorded));

      const outcome = await recordUsageInPrimaryRegion(payload);

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(retryable ? 2 : 1);
      expect(outcome).toEqual(
        retryable
          ? { kind: 'ok', result: recorded.result }
          : { kind: 'unavailable', reason: `http_${status}` }
      );
    }
  );

  test('does not retry a 400, because the payload cannot become valid', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'Invalid body' }, 400));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'http_400' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('does not retry a 401', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'Unauthorized' }, 401));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'http_401' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('stops after the attempt cap and reports unavailable', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'boom' }, 503));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome.kind).toBe('unavailable');
    expect(mockFetch).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(mockedCaptureException).toHaveBeenCalledTimes(1);
  });

  // A 2xx with an unreadable body is the same hazard as a schema mismatch: the
  // write may have committed, so it must fall back rather than re-send.
  test('does not retry an unreadable response body', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    });

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'unreadable_response' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // A malformed response may mean the write committed, so retrying risks nothing
  // (the receiver dedupes) but is pointless; the caller must reconcile instead.
  test('does not retry a malformed response body', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ status: 'nonsense' }));

    const outcome = await recordUsageInPrimaryRegion(payload);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'malformed_response' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('reports the failure to Sentry with the usage id for reconciliation', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'boom' }, 503));

    await recordUsageInPrimaryRegion(payload);

    const [, options] = mockedCaptureException.mock.calls[0] as [
      unknown,
      { tags: Record<string, string>; extra: Record<string, unknown> },
    ];
    expect(options.tags.source).toBe('recordUsageInPrimaryRegion');
    expect(options.extra.usageId).toBe(usageId);
  });
});

describe('shared usage region handoff transport', () => {
  test('resolves the endpoint and credential on APP_URL', async () => {
    const prepared = await prepareUsageRegionHandoff('/api/internal/usage/record');

    expect(prepared.kind).toBe('ready');
    if (prepared.kind !== 'ready') return;
    expect(prepared.handoff.endpoint.toString()).toBe(
      'https://app.example.com/api/internal/usage/record'
    );
    expect(prepared.handoff.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test('posts with the credential, no-store cache, redirect refusal, and a clamped signal', async () => {
    const prepared = await prepareUsageRegionHandoff('/api/internal/usage/record');
    if (prepared.kind !== 'ready') throw new Error(`unexpected: ${prepared.reason}`);
    mockFetch.mockResolvedValue(jsonResponse(recorded));

    await postUsageRegionHandoff({
      handoff: prepared.handoff,
      body: '{"ok":true}',
      timeoutMs: 0,
      headers: { 'x-usage-write-source': 'region_handoff' },
    });

    const [url, init] = mockFetch.mock.calls[0] as [URL, RequestInit];
    expect(url.toString()).toBe('https://app.example.com/api/internal/usage/record');
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"ok":true}');
    expect(init.cache).toBe('no-store');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'x-usage-write-source': 'region_handoff',
      [prepared.handoff.credential.header]: 'test-internal-secret',
    });
  });
});
