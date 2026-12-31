/* oxlint-disable max-lines -- one tRPC client suite; the unbatched routing, scoped headers, deadline, and observed-fetch cases share one hoisted link mock scaffold */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type TRPCClientError } from '@trpc/client';

import { PROFILE_SCOPE } from '@/lib/auth/uts-config';
import { mobileUtsProcedureScopes } from '@/lib/auth/uts-procedures';
import { type TelemetryBreadcrumb, type TelemetryEvent } from '@/lib/telemetry/error-sink';

type SplitCondition = (op: { path: string; context: Record<string, unknown> }) => boolean;

type TestOperation = { path: string; context: Record<string, unknown> };

type LinkHeaders = (args: {
  opList?: TestOperation[];
  op?: TestOperation;
}) => Promise<Record<string, string>>;

type LinkOptions = {
  headers?: LinkHeaders;
  fetch?: typeof fetch;
};

/** The subset of `fetch` the observed wrapper is called with in these cases. */
type ObservedFetch = (input: string, init?: RequestInit) => Promise<Response>;

const httpLinkMock = vi.hoisted(() => vi.fn((_options: LinkOptions) => ({})));
const httpBatchLinkMock = vi.hoisted(() => vi.fn((_options: LinkOptions) => ({})));
const createTRPCClientMock = vi.hoisted(() => vi.fn((_options: unknown) => ({})));
const splitLinkMock = vi.hoisted(() =>
  vi.fn((options: { condition: SplitCondition; true: unknown; false: unknown }) => [
    options.true,
    options.false,
  ])
);

const randomUUIDMock = vi.hoisted(() => vi.fn(() => 'test-request-id'));

const utsMocks = vi.hoisted(() => ({
  mobileAccessToken: vi.fn(),
  getStoredValue: vi.fn(),
}));

vi.mock('@trpc/client', async () => {
  const actual = await vi.importActual<{ TRPCClientError: typeof TRPCClientError }>('@trpc/client');
  return {
    createTRPCClient: createTRPCClientMock,
    httpLink: httpLinkMock,
    httpBatchLink: httpBatchLinkMock,
    splitLink: splitLinkMock,
    TRPCClientError: actual.TRPCClientError,
  };
});

vi.mock('@trpc/tanstack-react-query', () => ({
  createTRPCContext: vi.fn(() => ({
    TRPCProvider: { $$typeof: Symbol.for('react.provider') },
    useTRPC: vi.fn(),
  })),
}));

// The credential store and organization selection are native module graphs the Node test project
// cannot load; the link resolves them lazily, so the mocks speak for both.
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: utsMocks.mobileAccessToken }));
// The origin comes from the environment table, which a test build has no expo config to resolve;
// the mocked origin is the one the assertions below name on every minted credential.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiOrigin: () => 'https://api.example.com' }));
vi.mock('@/lib/auth/secure-store', () => ({ getItemAsync: utsMocks.getStoredValue }));
vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));

vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://api.example.com',
  E2E_LATENCY_MESSAGES_MS: 0,
  E2E_LATENCY_SESSION_MS: 0,
  // The ingest endpoint stays unset so a wiring test never posts latency.
  LATENCY_INGEST_URL: undefined,
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'selected-organization',
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.4',
}));

// The module registry resets after each case, so a case that asserts on a module `./trpc` imports
// imports it inside the case rather than statically: a static import would hold a copy from the
// graph the case never built.

afterEach(() => {
  vi.resetModules();
  httpLinkMock.mockClear();
  httpBatchLinkMock.mockClear();
  createTRPCClientMock.mockClear();
  splitLinkMock.mockClear();
  randomUUIDMock.mockClear();
  utsMocks.mobileAccessToken.mockReset();
  utsMocks.getStoredValue.mockReset();
});

async function loadLinks(): Promise<void> {
  httpLinkMock.mockReturnValue({});
  httpBatchLinkMock.mockReturnValue({});
  createTRPCClientMock.mockReturnValue({});
  await import('./trpc');
}

/** The batch link options one scope built, in creation order. */
function batchOptions(index = 0): LinkOptions {
  const options = httpBatchLinkMock.mock.calls[index]?.[0];
  if (options === undefined) {
    throw new Error('batch link options were not captured');
  }
  return options;
}

/**
 * Link call 0 is the unsupported-route fallback. Each scope then builds a GET link and a
 * single-request link, in table order, so the scoped single links sit at 2 + 2 * index.
 */
function singleOptions(index = 0): LinkOptions {
  const options = httpLinkMock.mock.calls[2 + 2 * index]?.[0];
  if (options === undefined) {
    throw new Error('single link options were not captured');
  }
  return options;
}

/** The scope the routing table gives a procedure. */
function scopeOfPath(path: string): string {
  for (const [scope, paths] of mobileUtsProcedureScopes()) {
    if (paths.has(path)) {
      return scope;
    }
  }
  throw new Error(`no scope routes ${path}`);
}

/**
 * The single link whose scope routes `path`. The link table is built from the scope map in reverse,
 * so the scoped single links appear in that same reversed order after the fallback link.
 */
function singleOptionsFor(path: string): LinkOptions {
  const scopes = [...mobileUtsProcedureScopes().keys()].toReversed();
  return singleOptions(scopes.indexOf(scopeOfPath(path)));
}

/** The batch link whose scope routes `path`; batch links appear in that same reversed order. */
function batchOptionsFor(path: string): LinkOptions {
  const scopes = [...mobileUtsProcedureScopes().keys()].toReversed();
  return batchOptions(scopes.indexOf(scopeOfPath(path)));
}

/**
 * The split whose condition takes a procedure out of the batch. A scope split answers `false` for
 * a path no scope routes, so only the unbatched split accepts it with `skipBatch` set.
 */
function unbatchedCondition(): SplitCondition {
  for (const call of splitLinkMock.mock.calls) {
    const { condition } = call[0];
    if (condition({ path: 'not.routed', context: { skipBatch: true } })) {
      return condition;
    }
  }
  throw new Error('unbatched split condition was not captured');
}

describe('unbatched routing', () => {
  beforeEach(async () => {
    utsMocks.getStoredValue.mockResolvedValue(null);
    utsMocks.mobileAccessToken.mockResolvedValue('test-token');
    await loadLinks();
  });

  it.each(['user.getMe', 'activeSessions.list', 'cliSessionsV2.getSessionMessagesPage'])(
    'sends %s as its own request',
    path => {
      expect(unbatchedCondition()({ path, context: {} })).toBe(true);
    }
  );

  // The server admits a blocked account only for a request whose every call is a self-cleanup
  // procedure, so each cleanup must ride the single link alone.
  it.each([
    'user.revokeCurrentDeviceSession',
    'user.unregisterPushToken',
    'user.unregisterActivityToken',
  ])('sends the self-cleanup %s as its own request', path => {
    expect(unbatchedCondition()({ path, context: {} })).toBe(true);
  });

  it('sends an organization-bound pending-interactions read as its own request', () => {
    expect(
      unbatchedCondition()({
        path: 'organizations.cloudAgentNext.getPendingInteractions',
        context: {},
      })
    ).toBe(true);
  });

  it('keeps the explicit skipBatch override for every path', () => {
    const condition = unbatchedCondition();
    expect(condition({ path: 'kiloPass.getState', context: { skipBatch: true } })).toBe(true);
    expect(condition({ path: 'kiloPass.getState', context: {} })).toBe(false);
  });

  it('gives every routed scope a batch link, a GET link, and a single link', () => {
    expect(httpBatchLinkMock.mock.calls.length).toBeGreaterThan(0);
    // The fallback is the only single-style link without a batch partner.
    expect(httpLinkMock.mock.calls.length).toBe(httpBatchLinkMock.mock.calls.length * 2 + 1);
  });
});

describe('scoped request headers', () => {
  beforeEach(async () => {
    utsMocks.mobileAccessToken.mockResolvedValue('test-token');
    await loadLinks();
  });

  it('mints the procedure scope credential for a single-request call', async () => {
    utsMocks.getStoredValue.mockResolvedValue(null);
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const epoch = currentAuthEpoch();
    const { headers } = singleOptionsFor('user.getMe');
    if (headers === undefined) {
      throw new Error('single link headers were not captured');
    }

    const result = await headers({
      op: { path: 'user.getMe', context: { mobileAuthEpoch: epoch } },
    });

    expect(utsMocks.mobileAccessToken).toHaveBeenCalledWith(
      PROFILE_SCOPE,
      'https://api.example.com',
      epoch
    );
    expect(result).toMatchObject({ Authorization: 'Bearer test-token' });
  });

  it('mints a personal credential for a single-request pending-interactions read', async () => {
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const epoch = currentAuthEpoch();
    const { headers } = singleOptionsFor('organizations.cloudAgentNext.getPendingInteractions');
    if (headers === undefined) {
      throw new Error('single link headers were not captured');
    }

    await headers({
      op: {
        path: 'organizations.cloudAgentNext.getPendingInteractions',
        context: { mobileAuthEpoch: epoch },
      },
    });

    expect(utsMocks.getStoredValue).not.toHaveBeenCalled();
    expect(utsMocks.mobileAccessToken).toHaveBeenCalledWith(
      'kilo-api:cloud-agent.pending-interactions.read',
      'https://api.example.com',
      epoch
    );
  });

  it('mints the batch scope credential for a batched call', async () => {
    utsMocks.getStoredValue.mockResolvedValue(null);
    const { currentAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const epoch = currentAuthEpoch();
    const { headers } = batchOptionsFor('user.getMe');
    if (headers === undefined) {
      throw new Error('batch link headers were not captured');
    }

    await headers({
      opList: [{ path: 'user.getMe', context: { mobileAuthEpoch: epoch } }],
    });

    expect(utsMocks.mobileAccessToken).toHaveBeenCalledWith(
      PROFILE_SCOPE,
      'https://api.example.com',
      epoch
    );
  });
});

const mockFetch = vi.fn();

describe('deadlineFetch', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('returns the response when fetch completes before the deadline', async () => {
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));
    const { deadlineFetch } = await import('./trpc');
    const response = await deadlineFetch('https://api.example.com/api/trpc');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects with RequestDeadlineError when the deadline expires', async () => {
    vi.useFakeTimers();
    try {
      // Fetch never resolves unless its signal aborts — simulates a hanging
      // backend where the only thing that cancels the request is the deadline.
      mockFetch.mockImplementation(
        (_url, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason as Error);
              return;
            }
            const id = setTimeout(resolve, 60_000, new Response('never'));
            signal?.addEventListener('abort', () => {
              clearTimeout(id);
              reject(signal.reason as Error);
            });
          })
      );
      const { deadlineFetch } = await import('./trpc');
      const promise = deadlineFetch('https://api.example.com/api/trpc');

      // Attach the rejection handler before the fake clock reaches the
      // deadline, so the settled promise never goes unhandled.
      const rejection = expect(promise).rejects.toThrow('timed out after 15000ms');
      await vi.advanceTimersByTimeAsync(15_001);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'header record',
      (startedAtMs: number) => ({ 'x-kilo-request-budget-start': String(startedAtMs) }),
    ],
    [
      'Headers instance',
      (startedAtMs: number) => new Headers({ 'x-kilo-request-budget-start': String(startedAtMs) }),
    ],
  ] as [string, (startedAtMs: number) => HeadersInit][])(
    'gives a request only the budget its auth headers left (%s)',
    async (_shape, buildHeaders) => {
      vi.useFakeTimers();
      try {
        let sentHeaders: RequestInit['headers'] = undefined;
        mockFetch.mockImplementation((_url, init?: RequestInit) => {
          sentHeaders = init?.headers;
          // Never settles: only the deadline can end this request.
          return Promise.withResolvers<Response>().promise;
        });
        const { deadlineFetch } = await import('./trpc');
        // The auth header build spent ten of the fifteen seconds waiting for
        // the unlock before this request started, so the request gets the five
        // left instead of a fresh full deadline.
        const promise = deadlineFetch('https://api.example.com/api/trpc', {
          headers: buildHeaders(Date.now() - 10_000),
        });
        const outcome = (async () => {
          try {
            await promise;
            return 'resolved';
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        })();

        await vi.advanceTimersByTimeAsync(5_001);
        await expect(Promise.race([outcome, Promise.resolve('still waiting')])).resolves.toBe(
          'Request timed out after 5000ms'
        );
        // The bookkeeping entry is the client's: it never reaches the wire.
        expect(new Headers(sentHeaders).get('x-kilo-request-budget-start')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('rejects immediately when the caller signal is already aborted', async () => {
    const { deadlineFetch } = await import('./trpc');
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));

    const promise = deadlineFetch('https://api.example.com/api/trpc', {
      signal: controller.signal,
    });

    await expect(promise).rejects.toThrow('caller cancelled');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects with the caller abort reason when the signal is aborted during fetch', async () => {
    vi.useFakeTimers();
    try {
      // Fetch hangs unless its signal aborts.
      mockFetch.mockImplementation(
        (_url, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason as Error);
              return;
            }
            signal?.addEventListener('abort', () => {
              reject(signal.reason as Error);
            });
          })
      );

      const { deadlineFetch } = await import('./trpc');
      const controller = new AbortController();
      const promise = deadlineFetch('https://api.example.com/api/trpc', {
        signal: controller.signal,
      });

      // Let the fetch start, then abort from the caller side. Attach the
      // rejection handler before aborting, so the settled promise never goes
      // unhandled.
      const rejection = expect(promise).rejects.toThrow('caller cancelled mid-flight');
      controller.abort(new Error('caller cancelled mid-flight'));

      await vi.advanceTimersByTimeAsync(0);

      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('network error reporting', () => {
  let events: TelemetryEvent[] = [];
  let breadcrumbs: TelemetryBreadcrumb[] = [];

  beforeEach(() => {
    events = [];
    breadcrumbs = [];
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // `vi.resetModules()` (outer afterEach) drops the module registry, so the
  // error-sink used by the freshly imported trpc.ts must be the same instance
  // the fake sink is installed on. Import the sink from that registry first.
  async function loadObservedFetch(): Promise<ObservedFetch> {
    const { setBreadcrumbSink, setTelemetrySink } = await import('@/lib/telemetry/error-sink');
    await loadLinks();
    setTelemetrySink(event => {
      events.push(event);
    });
    setBreadcrumbSink(breadcrumb => {
      breadcrumbs.push(breadcrumb);
    });

    const { fetch } = batchOptions();
    if (fetch === undefined) {
      throw new Error('the link fetch was not captured');
    }
    return fetch;
  }

  it('leaves one network breadcrumb and no event for a transport failure', async () => {
    const original = new Error('socket closed');
    mockFetch.mockRejectedValue(original);
    const observedFetch = await loadObservedFetch();

    await expect(
      observedFetch('https://api.example.com/api/trpc/session.list?batch=1')
    ).rejects.toBe(original);

    expect(events).toHaveLength(0);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]).toMatchObject({
      category: 'network',
      data: { source: 'trpc', path: '/api/trpc/session.list', outcome: 'failed' },
    });
  });

  it('reports a non-2xx response', async () => {
    mockFetch.mockResolvedValue(
      new Response('nope', { status: 503, statusText: 'Service Unavailable' })
    );
    const observedFetch = await loadObservedFetch();

    const response = await observedFetch('https://api.example.com/api/trpc/session.list');
    const { flushPendingNetworkErrorReports } = await import('@/lib/telemetry/network-errors');
    await flushPendingNetworkErrorReports();

    expect(response.status).toBe(503);
    expect(events).toHaveLength(1);
    expect(events[0]?.tags).toMatchObject({
      'error.source': 'trpc',
      'http.status': 503,
      'http.status_class': '5xx',
      'network.outcome': 'http_error',
    });
  });

  it('reports a 207 batched response once and still returns it', async () => {
    const body = [
      { result: { data: 'ok' } },
      {
        error: {
          message: 'bad request',
          code: -32_600,
          data: { code: 'BAD_REQUEST', httpStatus: 400, path: 'session.list' },
        },
      },
    ];
    mockFetch.mockResolvedValue(Response.json(body, { status: 207 }));
    const observedFetch = await loadObservedFetch();

    const response = await observedFetch('https://api.example.com/api/trpc/session.list?batch=1');
    const { flushPendingNetworkErrorReports } = await import('@/lib/telemetry/network-errors');
    await flushPendingNetworkErrorReports();

    expect(response.status).toBe(207);
    expect(events).toHaveLength(1);
    expect(events[0]?.level).toBe('warning');
    expect(events[0]?.tags).toMatchObject({
      'error.subsystem': 'network',
      'error.source': 'trpc',
      'http.status': 207,
      'network.outcome': 'http_error',
      'trpc.procedure': 'session.list',
      'trpc.code': 'BAD_REQUEST',
    });
  });
});

describe('latency wiring', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
    // The platform `crypto` API the request-id generator reads; the stub makes
    // the id deterministic. The same shape exists on iOS and Android Hermes.
    vi.stubGlobal('crypto', { randomUUID: randomUUIDMock });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stamps a request id on a single-request call', async () => {
    await loadLinks();
    const { fetch } = singleOptions();
    if (fetch === undefined) {
      throw new Error('the single link fetch was not captured');
    }
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));

    await fetch('https://api.example.com/api/trpc/user.getMe', {
      headers: { authorization: 'Bearer token' },
    });

    const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    const sent = new Headers(init?.headers);
    expect(sent.get('x-kilo-request-id')).toBe('test-request-id');
    expect(sent.get('authorization')).toBe('Bearer token');
  });

  it('stamps a unique request id when the platform crypto API has no randomUUID', async () => {
    vi.stubGlobal('crypto', {});
    await loadLinks();
    const { fetch } = batchOptions();
    if (fetch === undefined) {
      throw new Error('the link fetch was not captured');
    }
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));

    await fetch('https://api.example.com/api/trpc/user.getMe', {});
    await fetch('https://api.example.com/api/trpc/user.getMe', {});

    const firstInit = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    const secondInit = mockFetch.mock.calls[1]?.[1] as RequestInit | undefined;
    const first = new Headers(firstInit?.headers).get('x-kilo-request-id');
    const second = new Headers(secondInit?.headers).get('x-kilo-request-id');
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it('sends an empty JSON object body when a POST has none', async () => {
    await loadLinks();
    const { fetch } = batchOptions();
    if (fetch === undefined) {
      throw new Error('the link fetch was not captured');
    }
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));

    await fetch('https://api.example.com/api/trpc/activeSessions.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });

    const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.body).toBe('{}');
  });

  it('keeps a body the caller already provided', async () => {
    await loadLinks();
    const { fetch } = batchOptions();
    if (fetch === undefined) {
      throw new Error('the link fetch was not captured');
    }
    mockFetch.mockResolvedValue(new Response('ok', { status: 200 }));

    await fetch('https://api.example.com/api/trpc/activeSessions.list', {
      method: 'POST',
      body: '{"organizationId":null}',
    });

    const init = mockFetch.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.body).toBe('{"organizationId":null}');
  });
});
