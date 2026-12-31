import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isTrpcResponseErrorStatus } from '@/lib/telemetry/request-target';

const sentryMock = vi.hoisted(() => ({
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock('@sentry/react-native', () => sentryMock);

// The latency sink host is derived from the resolved config, so the mock keeps
// the module binding live: a test can swap in an override without a second
// module registry.
const configMock = vi.hoisted(() => ({
  latencyIngestUrl: 'https://latency.kiloapps.io' as string | undefined,
  kiloMcpUrl: 'https://mcp.kiloapps.io' as string | undefined,
}));

vi.mock('@/lib/config', () => ({
  get LATENCY_INGEST_URL() {
    return configMock.latencyIngestUrl;
  },
  get KILO_MCP_URL() {
    return configMock.kiloMcpUrl;
  },
}));

type InstallFn = () => void;

// Fast Refresh can re-evaluate the module, so each test loads a fresh module
// registry to exercise the guard the way a refresh would.
async function loadInstallErrorReporting(): Promise<InstallFn> {
  vi.resetModules();
  const mod = await import('./install-error-reporting');
  return mod.installErrorReporting;
}

const baseFetch = vi.fn();

// The install guard lives on `globalThis` (Fast Refresh keeps globals), so
// each test must clear it to exercise a fresh install.
const INSTALLED_FLAG = '__kiloErrorReportingInstalled__';

beforeEach(() => {
  sentryMock.addBreadcrumb.mockClear();
  sentryMock.captureException.mockClear();
  sentryMock.captureMessage.mockClear();
  configMock.latencyIngestUrl = 'https://latency.kiloapps.io';
  configMock.kiloMcpUrl = 'https://mcp.kiloapps.io';
  baseFetch.mockReset();
  vi.stubGlobal('fetch', baseFetch);
  vi.stubGlobal(INSTALLED_FLAG, undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('installErrorReporting', () => {
  it('routes an error event to captureException at warning level', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { captureTelemetry } = await import('@/lib/telemetry/error-sink');

    const error = new Error('boom');
    captureTelemetry({ level: 'warning', error, tags: { 'error.source': 'fetch' } });

    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureException).toHaveBeenCalledWith(
      error,
      expect.objectContaining({ level: 'warning', tags: { 'error.source': 'fetch' } })
    );
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
  });

  it('routes a message event to captureMessage', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { captureTelemetry } = await import('@/lib/telemetry/error-sink');

    captureTelemetry({ level: 'error', message: 'network down' });

    expect(sentryMock.captureMessage).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureMessage).toHaveBeenCalledWith(
      'network down',
      expect.objectContaining({ level: 'error' })
    );
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  it('routes a breadcrumb to addBreadcrumb and sends no event', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { addTelemetryBreadcrumb } = await import('@/lib/telemetry/error-sink');

    const breadcrumb = {
      category: 'auth',
      message: 'auth branch',
      level: 'warning',
      data: { 'auth.cause': 'user' },
    } as const;
    addTelemetryBreadcrumb(breadcrumb);

    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledWith(breadcrumb);
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  it('wraps the global fetch and leaves a breadcrumb, not an event, for a transport failure', async () => {
    const install = await loadInstallErrorReporting();
    install();

    const wrapped = globalThis.fetch;
    expect(wrapped).not.toBe(baseFetch);

    const failure = new Error('network down');
    baseFetch.mockRejectedValue(failure);

    await expect(wrapped('https://api.example.com/health')).rejects.toBe(failure);

    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledWith({
      category: 'network',
      level: 'warning',
      message: 'GET /health failed',
      data: {
        source: 'fetch',
        method: 'GET',
        path: '/health',
        outcome: 'failed',
        durationMs: expect.any(Number),
      },
    });
  });

  it('reports >=400 responses from non-tRPC requests, including shared-prefix paths', async () => {
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('bad gateway', { status: 502 }));

    await globalThis.fetch('https://api.example.com/health');
    await globalThis.fetch('https://api.example.com/api/trpc-proxy/health');

    expect(sentryMock.captureException).toHaveBeenCalledTimes(2);
    expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled();
  });

  it('skips /api/trpc URLs (the tRPC links own those)', async () => {
    const install = await loadInstallErrorReporting();
    install();

    const failure = new Error('trpc down');
    baseFetch.mockRejectedValue(failure);

    await expect(
      globalThis.fetch('https://api.example.com/api/trpc/session.list?batch=1')
    ).rejects.toBe(failure);

    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled();
  });

  it('skips non-http URLs', async () => {
    const install = await loadInstallErrorReporting();
    install();

    const failure = new Error('file missing');
    baseFetch.mockRejectedValue(failure);

    await expect(globalThis.fetch('file:///tmp/data')).rejects.toBe(failure);

    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled();
  });

  it('skips telemetry hosts so the SDK never observes itself', async () => {
    const install = await loadInstallErrorReporting();
    install();

    const sdkFailure = new Error('sdk transport down');

    baseFetch.mockRejectedValueOnce(sdkFailure);
    await expect(globalThis.fetch('https://us.i.posthog.com/batch/')).rejects.toBe(sdkFailure);

    baseFetch.mockRejectedValueOnce(sdkFailure);
    await expect(globalThis.fetch('https://o1.ingest.sentry.io/api/1/store/')).rejects.toBe(
      sdkFailure
    );

    baseFetch.mockRejectedValueOnce(sdkFailure);
    await expect(globalThis.fetch('https://api2.appsflyer.com/event')).rejects.toBe(sdkFailure);

    baseFetch.mockRejectedValueOnce(sdkFailure);
    await expect(globalThis.fetch('https://u.expo.dev/manifest')).rejects.toBe(sdkFailure);

    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.addBreadcrumb).not.toHaveBeenCalled();
  });

  // KILO-APP-293: the app's own fire-and-forget latency POST answered 504 and
  // was reported as a user-facing network error, although `postLatencyBatch`
  // swallows every outcome and the user never waits on it.
  it("skips the app's own latency sink so a 504 from it is not a user-facing error", async () => {
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('gateway timeout', { status: 504 }));

    const response = await globalThis.fetch('https://latency.kiloapps.io/v1/latency', {
      method: 'POST',
    });

    expect(response.status).toBe(504);
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
  });

  it('excludes an overridden latency ingest host too', async () => {
    configMock.latencyIngestUrl = 'https://latency-staging.example.com';
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('gateway timeout', { status: 504 }));

    await globalThis.fetch('https://latency-staging.example.com/v1/latency', { method: 'POST' });

    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  // KILO-APP-3VA: the MCP Streamable HTTP client opens an optional SSE stream
  // with a GET, and the server answers 405 to say it offers none. The SDK
  // returns on that status and carries on over POST, so the answer names no
  // defect; reporting it filed an issue per discovery. The probe is known by
  // the mark the client's own fetch puts on it, never by its URL.
  it('leaves a marked MCP SSE probe as a breadcrumb and files no issue', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { withMcpSseProbeMarking } = await import('./mcp-sse-probe');
    const clientFetch = withMcpSseProbeMarking(globalThis.fetch);

    baseFetch.mockResolvedValue(new Response('', { status: 405 }));

    const response = await clientFetch('https://tools.example.com/connect', {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });

    expect(response.status).toBe(405);
    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).not.toHaveBeenCalled();
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'network' })
    );
  });

  it('still reports a plain GET 405 to the same URL the probe used', async () => {
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('', { status: 405 }));

    await globalThis.fetch('https://tools.example.com/connect', { method: 'GET' });

    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  // The mark is the invocation, not the URL: a plain GET that settles while
  // a probe to the same URL is still in flight must not ride on its mark.
  it('still reports a plain GET that settles while a probe to the same URL is in flight', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { withMcpSseProbeMarking } = await import('./mcp-sse-probe');
    const clientFetch = withMcpSseProbeMarking(globalThis.fetch);
    const url = 'https://tools.example.com/connect';

    const { promise: probeResponse, resolve: settleProbe } = Promise.withResolvers<Response>();
    baseFetch.mockImplementationOnce(() => probeResponse);
    baseFetch.mockResolvedValue(new Response('', { status: 405 }));

    const probe = clientFetch(url, { method: 'GET', headers: { Accept: 'text/event-stream' } });
    await globalThis.fetch(url, { method: 'GET' });
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);

    settleProbe(new Response('', { status: 405 }));
    await probe;
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
  });

  it('still reports a marked fetch’s non-probe GET and failing POST', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const { withMcpSseProbeMarking } = await import('./mcp-sse-probe');
    const clientFetch = withMcpSseProbeMarking(globalThis.fetch);

    baseFetch.mockResolvedValue(new Response('', { status: 405 }));
    await clientFetch('https://tools.example.com/connect', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);

    baseFetch.mockResolvedValue(new Response('', { status: 503 }));
    await clientFetch('https://tools.example.com/connect', { method: 'POST' });
    expect(sentryMock.captureException).toHaveBeenCalledTimes(2);
  });

  it('still reports a failing POST to the MCP endpoint', async () => {
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('', { status: 500 }));

    const response = await globalThis.fetch('https://mcp.kiloapps.io/mcp', { method: 'POST' });

    expect(response.status).toBe(500);
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  // The rule is the marked probe, not "a GET answered 405": another endpoint
  // answering 405 means the app used a method it does not accept.
  it('still reports a 405 from another endpoint', async () => {
    const install = await loadInstallErrorReporting();
    install();

    baseFetch.mockResolvedValue(new Response('', { status: 405 }));

    await globalThis.fetch('https://api.example.com/health');

    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  // The exclusion is scoped to the app's own sink: the control plane still
  // reports. The global wrapper skips `/api/trpc` (the tRPC links own those),
  // so the reporter that owns a control-plane call is the one lib/trpc.ts
  // builds at `observedFetch` (lib/trpc.ts:108). It is rebuilt here with the
  // same options so the assertion runs against the sink `install()` wired.
  it('still reports a control-plane 504 through the tRPC reporter', async () => {
    const install = await loadInstallErrorReporting();
    install();

    const { createNetworkErrorFetch, flushPendingNetworkErrorReports, readTrpcResponseError } =
      await import('@/lib/telemetry/network-errors');
    // A resolving fake fetch via `vi.fn`, the shape the sibling suite uses:
    // an inline `async () => new Response(...)` trips both `require-await`
    // (no await) and `promise-function-async` once the async is dropped.
    const gatewayTimeoutFetch = vi.fn();
    gatewayTimeoutFetch.mockResolvedValue(new Response('gateway timeout', { status: 504 }));
    const observedFetch = createNetworkErrorFetch(gatewayTimeoutFetch as unknown as typeof fetch, {
      source: 'trpc',
      isResponseError: isTrpcResponseErrorStatus,
      readResponseError: readTrpcResponseError,
    });

    await observedFetch('https://api.kilo.ai/api/trpc/activeSessions.list?batch=1', {
      method: 'POST',
    });
    await flushPendingNetworkErrorReports();

    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMock.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({
          'error.subsystem': 'network',
          'error.source': 'trpc',
          'network.outcome': 'http_error',
        }),
        contexts: expect.objectContaining({
          network: expect.objectContaining({
            url: 'https://api.kilo.ai/api/trpc/activeSessions.list',
            status: 504,
          }),
        }),
      })
    );
  });

  it('does not wrap twice when called again', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const first = globalThis.fetch;

    install();

    expect(globalThis.fetch).toBe(first);

    baseFetch.mockRejectedValue(new Error('once'));
    await expect(first('https://api.example.com/health')).rejects.toThrow('once');

    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
  });

  it('does not stack wrappers when a fresh module instance installs again', async () => {
    const install = await loadInstallErrorReporting();
    install();
    const first = globalThis.fetch;

    // Fast Refresh re-evaluates install-error-reporting.ts; the globalThis
    // guard must survive the fresh module instance.
    const installAfterRefresh = await loadInstallErrorReporting();
    installAfterRefresh();

    expect(globalThis.fetch).toBe(first);

    baseFetch.mockRejectedValue(new Error('refreshed'));
    await expect(first('https://api.example.com/health')).rejects.toThrow('refreshed');

    expect(sentryMock.addBreadcrumb).toHaveBeenCalledTimes(1);
  });
});
