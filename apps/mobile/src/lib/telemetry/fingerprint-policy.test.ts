/**
 * Fingerprint-policy proof.
 *
 * Drives the real telemetry sink (`installSentrySink`, via
 * `installErrorReporting`) and the real `beforeSend` (`scrubEvent`), then groups
 * the captured events the way Sentry would — by fingerprint. One pair differs
 * only by the ephemeral port, one only by the build worktree path, one only by
 * host and port, one differs in the HTTP outcome (401 against 412), and one
 * pair is a 207 batch that differs only in the inner failure status.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  STORE_FAILURE_KEY,
  type StoreCreditProductsDiagnostics,
  StoreCreditProductsError,
} from '@/lib/credits/store-products-loader';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import {
  createNetworkErrorFetch,
  readTrpcResponseError,
  reportNetworkError,
  resetNetworkErrorReports,
} from '@/lib/telemetry/network-errors';
import { NETWORK_BODY_CONTEXT, scrubEvent } from '@/lib/telemetry/sentry-scrub';
import { installErrorReporting } from './install-error-reporting';

const sentryMock = vi.hoisted(() => ({
  captureException: vi.fn<(error: unknown, options?: Record<string, unknown>) => void>(),
  captureMessage: vi.fn(),
}));

vi.mock('@sentry/react-native', () => sentryMock);

const INSTALLED_FLAG = '__kiloErrorReportingInstalled__';

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn());
  vi.stubGlobal(INSTALLED_FLAG, undefined);
  installErrorReporting();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  sentryMock.captureException.mockClear();
  // Each case proves grouping, so every report in it is the process's first.
  resetNetworkErrorReports();
});

/** A captured event after the real `beforeSend` (`scrubEvent`) has run. */
type ScrubbedEvent = {
  fingerprint?: unknown;
  contexts?: Record<string, unknown>;
  exception?: { values?: { type?: string; value?: string }[] };
};

/**
 * The event the SDK hands to `beforeSend` for a captured error, after
 * `extraErrorDataIntegration` has run: the integration writes the thrown
 * error's own properties (none, for our synthetic `Error`) under
 * `contexts[error.name]`, so that key is replaced with `{}` regardless of what
 * the capture site stored there.
 */
function sdkEvent(error: unknown, options: Record<string, unknown> | undefined): unknown {
  const type = error instanceof Error && error.name.length > 0 ? error.name : 'Error';
  const value = error instanceof Error ? error.message : undefined;
  const exception: Record<string, unknown> = { type };
  if (value !== undefined) {
    exception.value = value;
  }
  const contexts = {
    ...(options?.contexts as Record<string, unknown> | undefined),
    [type]: {},
  };
  return { ...options, exception: { values: [exception] }, contexts };
}

/**
 * Build the event the SDK would send for a captured error and run it through
 * the app's real `beforeSend` (`scrubEvent`), which is the policy under test.
 */
function scrubCapture(error: unknown, options: Record<string, unknown> | undefined): ScrubbedEvent {
  return scrubEvent(sdkEvent(error, options)) as ScrubbedEvent;
}

/** The Sentry group key: the fingerprint, or the SDK default when there is none. */
function groupKey(event: ScrubbedEvent): string {
  const fingerprint = event.fingerprint;
  return Array.isArray(fingerprint) ? fingerprint.join(' | ') : '<sentry-default>';
}

function groupKeys(): string[] {
  return sentryMock.captureException.mock.calls.map(([error, options]) =>
    groupKey(scrubCapture(error, options))
  );
}

describe('fingerprint policy', () => {
  it('groups two events that differ only by the ephemeral port', () => {
    for (const port of [10_416, 10_216]) {
      reportNetworkError({
        source: 'fetch',
        url: `http://127.0.0.1:${port}/v1/latency`,
        method: 'POST',
        status: 401,
        durationMs: 5,
      });
      // One event per endpoint and outcome per process, so the second port is
      // another process's first report: grouping is what this case proves.
      resetNetworkErrorReports();
    }

    const [first, second] = groupKeys();
    expect(first).toBe('network-error | fetch | /v1/latency | http.401');
    expect(second).toBe(first);
  });

  it('groups two unhandled events that differ only by the build worktree path', () => {
    for (const root of ['/home/ci/worktrees/a1', '/home/ci/worktrees/b2']) {
      captureTelemetry({
        level: 'error',
        error: new Error(
          `fetch failed at ${root}/apps/mobile/node_modules/expo-modules-core/build/ExpoFetch.ts:12:3`
        ),
      });
    }

    const [first, second] = groupKeys();
    expect(first).toBe('Error | fetch failed at <path>');
    expect(second).toBe(first);
  });

  it('groups two unhandled native failures that differ only by host and port', () => {
    for (const target of ['/127.0.0.1:10416', '/10.0.2.2:8080']) {
      captureTelemetry({
        level: 'error',
        error: new Error(
          `Error: fetch failed: java.net.ConnectException: Failed to connect to ${target}`
        ),
      });
    }

    const [first, second] = groupKeys();
    expect(first).toBe(
      'Error | Error: fetch failed: java.net.ConnectException: Failed to connect to <host>'
    );
    expect(second).toBe(first);
  });

  it('separates two events that differ in the HTTP outcome (401 against 412)', () => {
    for (const status of [401, 412]) {
      reportNetworkError({
        source: 'trpc',
        url: 'http://127.0.0.1:10416/api/trpc/activeSessions.createWebTicket',
        method: 'POST',
        status,
        durationMs: 5,
      });
    }

    const [first, second] = groupKeys();
    expect(first).toBe('network-error | trpc | activeSessions.createWebTicket | http.401');
    expect(second).toBe('network-error | trpc | activeSessions.createWebTicket | http.412');
    expect(second).not.toBe(first);
  });

  it('keeps two tRPC procedures distinct when their names carry long word chains', () => {
    const procedures = ['user.getNotificationPreferences', 'user.setNotificationPreferences'];
    for (const procedure of procedures) {
      reportNetworkError({
        source: 'trpc',
        url: `http://127.0.0.1:10416/api/trpc/${procedure}`,
        method: 'POST',
        status: 500,
        durationMs: 5,
      });
      resetNetworkErrorReports();
    }

    const [first, second] = groupKeys();
    expect(first).toBe('network-error | trpc | user.getNotificationPreferences | http.500');
    expect(second).toBe('network-error | trpc | user.setNotificationPreferences | http.500');
    expect(second).not.toBe(first);
  });

  it('separates two 207 batches that differ only in the inner failure status', async () => {
    const report = async (httpStatus: number) => {
      const body = [
        { result: { data: 'ok' } },
        {
          error: {
            message: 'failed',
            code: -32_000,
            data: { code: 'BAD_REQUEST', httpStatus, path: 'session.list' },
          },
        },
      ];
      const response = Response.json(body, { status: 207, statusText: 'Multi-Status' });
      const fetchMock = vi.fn();
      fetchMock.mockResolvedValue(response);
      const wrapped = createNetworkErrorFetch(fetchMock as unknown as typeof fetch, {
        source: 'trpc',
        isResponseError: status => status >= 400 || status === 207,
        readResponseError: readTrpcResponseError,
      });

      await wrapped('http://127.0.0.1:10416/api/trpc/session.list?batch=1');
    };

    await report(400);
    await report(500);

    const [first, second] = groupKeys();
    expect(first).toBe('network-error | trpc | session.list | http.400');
    expect(second).toBe('network-error | trpc | session.list | http.500');
    expect(second).not.toBe(first);
  });

  it('separates two store failures by the store SDK failure code and titles each one', () => {
    const diagnostics: StoreCreditProductsDiagnostics = {
      storefront: 'app_store',
      backendPackCount: 4,
      storeListingCount: 0,
      matchedCount: 0,
      requestedProductIds: ['credits.usd10.v1'],
      returnedProductIds: [],
    };
    for (const code of ['service-error', 'purchase-verification-finish-failed']) {
      reportAppError(
        new StoreCreditProductsError(STORE_FAILURE_KEY, diagnostics, {
          cause: Object.assign(new Error('Failed to query product for sku'), {
            name: '[expo-iap]: PurchaseError',
            code,
          }),
        }),
        { source: 'query', queryKey: ['credits', 'storeProducts', 'app_store'] }
      );
    }

    const [first, second] = groupKeys();
    expect(first).toBe(
      'credit-catalog-query | store-error | app_store | purchase-error | service-error'
    );
    expect(second).toBe(
      'credit-catalog-query | store-error | app_store | purchase-error | purchase-verification-finish-failed'
    );

    const titles = sentryMock.captureException.mock.calls.map(([error, options]) => {
      const entry = scrubCapture(error, options).exception?.values?.[0];
      return `${entry?.type ?? 'Error'}: ${entry?.value ?? ''}`;
    });
    expect(titles).toEqual([
      'StoreCreditProductsError: Store credit pack lookup failed: purchase-error (service-error)',
      'StoreCreditProductsError: Store credit pack lookup failed: purchase-error (purchase verification finish failed)',
    ]);
  });

  it('keeps only the tRPC metadata of the body and no token in the fingerprint', () => {
    reportNetworkError({
      source: 'trpc',
      url: 'http://127.0.0.1:10416/api/trpc/session.list?input=%7B%22token%22%3A%22supersecret%22%7D',
      method: 'POST',
      durationMs: 5,
      error: {
        message: 'alice@example.com is not allowed',
        data: {
          code: 'UNAUTHORIZED',
          path: 'session.list',
          token: 'abcdefghijklmnopqrst',
          email: 'alice@example.com',
        },
      },
    });

    const call = sentryMock.captureException.mock.calls[0];
    if (call === undefined) {
      throw new Error('expected one captured exception');
    }
    const [error, options] = call;
    const event = scrubCapture(error, options);
    const fingerprint = JSON.stringify(event.fingerprint);

    // The body reaches the event only as its metadata — not under the
    // exception name `extraErrorDataIntegration` overwrites with `{}` — and
    // scrubEvent keeps that context to the same allow-list.
    expect(event.contexts?.[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'UNAUTHORIZED',
      path: 'session.list',
    });
    const serialized = JSON.stringify(event.contexts);
    expect(serialized).not.toContain('abcdefghijklmnopqrst');
    expect(serialized).not.toContain('alice@example.com');
    expect(fingerprint).not.toContain('abcdefghijklmnopqrst');
    expect(fingerprint).not.toContain('supersecret');
    expect(fingerprint).not.toContain('input=');
  });
});
