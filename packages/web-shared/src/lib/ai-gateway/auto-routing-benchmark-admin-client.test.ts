import {
  getBenchmarkConfig,
  getCustomRouterStatusesBatch,
  getPaidBenchmarkProgress,
  updateBenchmarkConfig,
  listBenchmarkRuns,
  getBenchmarkRunSummaries,
  startBenchmarkRun,
  getBenchmarkRoutingTable,
  getBenchmarkRegistry,
  requeueBenchmarkRegistry,
  readmitBenchmarkProfile,
  registerOwnerBenchmarkProfiles,
} from './auto-routing-benchmark-admin-client';
import { installAutoRoutingSender } from './auto-routing-sender';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_BENCHMARK_WORKER_URL: 'https://benchmark-worker.example.com',
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const configResponse = {
  config: {
    router: 'efficient' as const,
    accuracyNoiseBand: 0.05,
    classifierModels: ['anthropic/claude-haiku-4'],
    deciderModels: [{ id: 'anthropic/claude-sonnet-4' }],
    minAccuracy: 0.8,
    productionTokenProfile: null,
    switchHorizonTurns: null,
    benchmarkUserId: null,
    benchmarkOrgId: null,
    updatedAt: null,
    updatedBy: null,
  },
};

const runsResponse = {
  runs: [
    {
      id: 'run-1',
      router: 'efficient',
      kind: 'classifier',
      purpose: 'platform',
      status: 'completed',
      startedAt: '2026-06-01T00:00:00Z',
      completedAt: '2026-06-01T01:00:00Z',
      error: null,
    },
  ],
  runningRunIds: [],
};

describe('auto routing benchmark admin client', () => {
  beforeEach(() => {
    // The receiver admits only its scoped STS token, so the sender supplies one.
    installAutoRoutingSender(async () => ({
      kind: 'sts',
      authorization: 'Bearer admin-test-sts',
    }));
    mockFetch.mockReset();
  });

  afterEach(() => {
    globalThis.__kilocodeAutoRoutingSender = undefined;
    jest.restoreAllMocks();
  });

  it('propagates error body when upstream responds with a non-OK status', async () => {
    mockFetch.mockResolvedValue({
      status: 404,
      ok: false,
      json: () => Promise.resolve({ error: 'not found' }),
    });

    await expect(getBenchmarkConfig()).resolves.toEqual({
      status: 404,
      body: { error: 'not found' },
    });
  });

  it('updates the benchmark config and sends x-updated-by header', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve(configResponse),
    });

    await updateBenchmarkConfig(configResponse.config, 'admin@kilocode.ai');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/config?router=efficient',
      {
        method: 'PUT',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
          'content-type': 'application/json',
          'x-updated-by': 'admin@kilocode.ai',
        },
        body: JSON.stringify(configResponse.config),
      }
    );
  });

  it('keeps the save warnings the worker returns with the saved config', async () => {
    const saved = {
      ...configResponse,
      warnings: [{ kind: 'routing_table_publish_failed', message: 'publish failed' }],
    };
    mockFetch.mockResolvedValue({ status: 200, ok: true, json: () => Promise.resolve(saved) });

    await expect(
      updateBenchmarkConfig(configResponse.config, 'admin@kilocode.ai')
    ).resolves.toMatchObject({ status: 200, body: { warnings: saved.warnings } });
  });

  it('lists benchmark runs', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve(runsResponse),
    });

    await expect(listBenchmarkRuns()).resolves.toEqual({
      status: 200,
      body: runsResponse,
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/runs?router=efficient',
      {
        method: 'GET',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
        },
      }
    );
  });

  it('propagates error body from listBenchmarkRuns on non-OK status', async () => {
    mockFetch.mockResolvedValue({
      status: 401,
      ok: false,
      json: () => Promise.resolve({ error: 'unauthorized' }),
    });

    await expect(listBenchmarkRuns()).resolves.toEqual({
      status: 401,
      body: { error: 'unauthorized' },
    });
  });

  it('drops the summaries an older worker still embeds in the run list', async () => {
    const [run] = runsResponse.runs;
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ runs: [{ ...run, summaries: [{ model: 'm' }] }] }),
    });

    await expect(listBenchmarkRuns()).resolves.toEqual({ status: 200, body: { runs: [run] } });
  });

  it('fetches one run’s summaries by encoded run id and router', async () => {
    const summaries = {
      summaries: [
        {
          model: 'openai/gpt-5-mini',
          variant: null,
          routeKey: 'debugging/bug_fixing',
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgLatencyMs: 1200,
          p50LatencyMs: 1100,
          p95LatencyMs: 2000,
          cases: 10,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
        },
      ],
    };
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve(summaries),
    });

    await expect(getBenchmarkRunSummaries('decider/1', 'frontier')).resolves.toEqual({
      status: 200,
      body: summaries,
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/runs/decider%2F1/summaries?router=frontier',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('starts a benchmark run with the given kind, force flag and queue', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ runId: 'run-2', enqueuedModels: 3, skippedModels: [] }),
    });

    await expect(startBenchmarkRun('classifier', false, 'platform')).resolves.toEqual({
      status: 200,
      body: {
        runId: 'run-2',
        enqueuedModels: 3,
        skippedModels: [],
        startedRuns: [],
        drainErrors: [],
      },
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/runs?router=efficient',
      {
        method: 'POST',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'classifier',
          force: false,
          queue: 'platform',
          router: 'efficient',
        }),
      }
    );
  });

  it('starts a run for both registry queues', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () =>
        Promise.resolve({
          runId: 'decider-1',
          enqueuedModels: 5,
          skippedModels: [],
          startedRuns: [
            { runId: 'decider-1', purpose: 'platform', entryCount: 2 },
            { runId: 'user-1', purpose: 'user', entryCount: 3 },
          ],
        }),
    });

    const result = await startBenchmarkRun('decider', false, 'both');

    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/runs?router=efficient',
      {
        method: 'POST',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ kind: 'decider', force: false, queue: 'both', router: 'efficient' }),
      }
    );
    expect(result.body).toMatchObject({
      startedRuns: [
        { runId: 'decider-1', purpose: 'platform', entryCount: 2 },
        { runId: 'user-1', purpose: 'user', entryCount: 3 },
      ],
    });
  });

  it('requeues a queue without asking the worker to ignore the backoff', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ requeued: 2 }),
    });

    await expect(requeueBenchmarkRegistry('platform', 'frontier')).resolves.toEqual({
      status: 200,
      body: { requeued: 2 },
    });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/registry/requeue?router=frontier',
      {
        method: 'POST',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'platform', router: 'frontier' }),
      }
    );
  });

  it('asks the worker to ignore the retry backoff on the immediate route', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ requeued: 4 }),
    });

    await expect(
      requeueBenchmarkRegistry('platform', 'frontier', { ignoreBackoff: true })
    ).resolves.toEqual({ status: 200, body: { requeued: 4 } });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/registry/requeue-immediate?router=frontier',
      {
        method: 'POST',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'platform', router: 'frontier' }),
      }
    );
  });

  it('re-admits one pair through the dedicated readmit route', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ refreshed: [], unavailable: [], skipped: [] }),
    });

    await readmitBenchmarkProfile({ model: 'vendor/model', variant: null }, 'frontier');
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://benchmark-worker.example.com/admin/registry/readmit?router=frontier');
    expect(JSON.parse(init.body as string)).toEqual({
      router: 'frontier',
      mode: 'readmit',
      entries: [{ model: 'vendor/model', variant: null }],
    });
  });

  it('falls back once to the legacy refresh route when readmit is missing', async () => {
    mockFetch
      .mockResolvedValueOnce({
        status: 404,
        ok: false,
        json: () => Promise.resolve({ error: 'not found' }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: () => Promise.resolve({ refreshed: [], unavailable: [], skipped: [] }),
      });

    await expect(
      readmitBenchmarkProfile({ model: 'vendor/model', variant: null }, 'frontier')
    ).resolves.toEqual({ status: 200, body: { refreshed: [], unavailable: [], skipped: [] } });
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://benchmark-worker.example.com/admin/registry/readmit?router=frontier',
      'https://benchmark-worker.example.com/admin/registry/refresh?router=frontier',
    ]);
    const [, fallback] = mockFetch.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(fallback.body as string)).toEqual({
      router: 'frontier',
      mode: 'refresh',
      entries: [{ model: 'vendor/model', variant: null }],
      failedOnly: true,
    });
  });

  it.each([
    { status: 409, error: 'Selected profiles are running.' },
    { status: 400, error: 'Invalid profile refresh request' },
    { status: 503, error: 'D1 unavailable' },
  ])('does not fall back on a $status from the readmit route', async ({ status, error }) => {
    mockFetch.mockResolvedValue({
      status,
      ok: false,
      json: () => Promise.resolve({ error }),
    });

    await expect(
      readmitBenchmarkProfile({ model: 'vendor/model', variant: null })
    ).resolves.toEqual({ status, body: { error } });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toContain('/admin/registry/readmit?router=efficient');
  });

  it('gets the benchmark routing table', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ table: null, publishedAt: null }),
    });

    await expect(getBenchmarkRoutingTable()).resolves.toEqual({
      status: 200,
      body: { table: null, publishedAt: null },
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/routing-table?router=efficient',
      {
        method: 'GET',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: {
          authorization: 'Bearer admin-test-sts',
        },
      }
    );
  });

  it('builds the routing table path from the shared contract constant', async () => {
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.resolve({ table: null, publishedAt: null }),
    });
    jest.resetModules();
    jest.doMock('@kilocode/auto-routing-contracts', () => ({
      ...jest.requireActual<object>('@kilocode/auto-routing-contracts'),
      BENCHMARK_ROUTING_TABLE_PATH: '/admin/shared-routing-table',
    }));
    const clientWithSharedPath = await import('./auto-routing-benchmark-admin-client');
    jest.dontMock('@kilocode/auto-routing-contracts');

    await expect(clientWithSharedPath.getBenchmarkRoutingTable('frontier')).resolves.toEqual({
      status: 200,
      body: { table: null, publishedAt: null },
    });
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'https://benchmark-worker.example.com/admin/shared-routing-table?router=frontier'
    );
  });

  it('passes frontier on every selectable endpoint', async () => {
    mockFetch.mockResolvedValue({
      status: 404,
      ok: false,
      json: () => Promise.resolve({ error: 'not configured' }),
    });
    await getBenchmarkConfig('frontier');
    await updateBenchmarkConfig(
      { ...configResponse.config, router: 'frontier' },
      'admin@kilocode.ai'
    );
    await listBenchmarkRuns({ router: 'frontier' });
    await startBenchmarkRun('decider', false, 'platform', 'frontier');
    await getBenchmarkRegistry('frontier');
    await requeueBenchmarkRegistry('platform', 'frontier');
    await getBenchmarkRoutingTable('frontier');
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      'https://benchmark-worker.example.com/admin/config?router=frontier',
      'https://benchmark-worker.example.com/admin/config?router=frontier',
      'https://benchmark-worker.example.com/admin/runs?router=frontier',
      'https://benchmark-worker.example.com/admin/runs?router=frontier',
      'https://benchmark-worker.example.com/admin/registry?router=frontier',
      'https://benchmark-worker.example.com/admin/registry/requeue?router=frontier',
      'https://benchmark-worker.example.com/admin/routing-table?router=frontier',
    ]);
  });

  it('registers owner profiles for the requested base router', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ statuses: [] }),
    });

    const result = await registerOwnerBenchmarkProfiles({
      router: 'frontier',
      ownerType: 'org',
      ownerId: 'org-1',
      entries: [{ model: 'anthropic/claude-sonnet-4' }],
    });

    expect(result).toEqual({ ok: true });
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://benchmark-worker.example.com/admin/profiles/register?router=frontier'
    );
    expect(JSON.parse(init.body as string)).toEqual({
      router: 'frontier',
      ownerType: 'org',
      ownerId: 'org-1',
      entries: [{ model: 'anthropic/claude-sonnet-4' }],
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps the worker error for a rejected profile registration', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Custom profiles are only supported by the efficient router' }),
    });

    const result = await registerOwnerBenchmarkProfiles({
      router: 'frontier',
      ownerType: 'user',
      ownerId: 'user-1',
      entries: [{ model: 'anthropic/claude-sonnet-4' }],
    });

    expect(result).toEqual({
      ok: false,
      status: 400,
      error: { error: 'Custom profiles are only supported by the efficient router' },
    });
  });

  it('resolves the registration path from an endpoint with a trailing slash', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ statuses: [] }),
    });
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      AUTO_ROUTING_BENCHMARK_WORKER_URL: 'https://benchmark-worker.example.com/',
    }));
    const clientWithTrailingSlash = await import('./auto-routing-benchmark-admin-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    const result = await clientWithTrailingSlash.registerOwnerBenchmarkProfiles({
      router: 'frontier',
      ownerType: 'org',
      ownerId: 'org-1',
      entries: [{ model: 'anthropic/claude-sonnet-4' }],
    });

    expect(result).toEqual({ ok: true });
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://benchmark-worker.example.com/admin/profiles/register?router=frontier'
    );
  });

  it('requires an https or loopback benchmark worker endpoint', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      AUTO_ROUTING_BENCHMARK_WORKER_URL: 'http://benchmark-worker.example.com',
    }));
    // The worker URL is read when the module loads, so the check needs a second module instance.
    const clientWithRejectedEndpoint = await import('./auto-routing-benchmark-admin-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    const result = await clientWithRejectedEndpoint.registerOwnerBenchmarkProfiles({
      router: 'efficient',
      ownerType: 'user',
      ownerId: 'user-1',
      entries: [{ model: 'anthropic/claude-sonnet-4' }],
    });

    expect(result).toEqual({
      ok: false,
      status: 500,
      error: { error: 'Auto routing benchmark worker is not configured' },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends nothing when the benchmark worker URL resolves unconfigured', async () => {
    jest.resetModules();
    // config.server resolves '' outside production when the URL is unset or production.
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
      AUTO_ROUTING_BENCHMARK_WORKER_URL: '',
    }));
    // The worker URL is read when the module loads, so this needs a second module instance.
    const unconfigured = await import('./auto-routing-benchmark-admin-client');
    jest.dontMock('@kilocode/web-shared/lib/config.server');

    await expect(unconfigured.getBenchmarkConfig()).resolves.toEqual({
      status: 500,
      body: { error: 'Auto routing benchmark worker is not configured' },
    });
    await expect(
      unconfigured.registerOwnerBenchmarkProfiles({
        router: 'efficient',
        ownerType: 'user',
        ownerId: 'user-1',
        entries: [{ model: 'anthropic/claude-sonnet-4' }],
      })
    ).resolves.toEqual({
      ok: false,
      status: 500,
      error: { error: 'Auto routing benchmark worker is not configured' },
    });
    await expect(
      unconfigured.pausePaidBenchmarkAdminRequest('00000000-0000-4000-8000-000000000001')
    ).resolves.toEqual({
      status: 500,
      body: { error: 'Auto routing benchmark worker is not configured' },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('applies an abort deadline to profile registration', async () => {
    const controller = new AbortController();
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    mockFetch.mockImplementation((_url: string, init: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      // The secret read awaits before fetch, so the deadline can already have fired by now.
      if (init.signal?.aborted) reject(init.signal.reason);
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      return promise;
    });

    try {
      const pending = registerOwnerBenchmarkProfiles({
        router: 'efficient',
        ownerType: 'user',
        ownerId: 'user-1',
        entries: [{ model: 'anthropic/claude-sonnet-4' }],
      });
      const rejection = expect(pending).rejects.toThrow('Benchmark admission timed out');
      controller.abort(new DOMException('Benchmark admission timed out', 'TimeoutError'));

      await rejection;
      expect(timeout).toHaveBeenCalledWith(5_000);
      expect(mockFetch.mock.calls[0]?.[1].signal).toBe(controller.signal);
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps the caller deadline active while reading the registration response body', async () => {
    const controller = new AbortController();
    const bodyStarted = Promise.withResolvers<void>();
    mockFetch.mockImplementation(async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      json: () =>
        new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
          bodyStarted.resolve();
        }),
    }));

    const pending = registerOwnerBenchmarkProfiles(
      {
        router: 'efficient',
        ownerType: 'user',
        ownerId: 'user-1',
        entries: [{ model: 'anthropic/claude-sonnet-4' }],
      },
      controller.signal
    );
    await bodyStarted.promise;
    controller.abort(new DOMException('Benchmark admission timed out', 'TimeoutError'));

    await expect(pending).resolves.toEqual({
      ok: false,
      status: 502,
      error: { error: 'Request failed: 200' },
    });
    expect(mockFetch.mock.calls[0]?.[1].signal).toBe(controller.signal);
  });

  it('carries the Retry-After of an overloaded paid-benchmark reply', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '7' }),
      json: async () => ({
        error: 'Service temporarily overloaded',
        message: 'Benchmark database is temporarily overloaded; retry shortly.',
      }),
    });

    await expect(
      getPaidBenchmarkProgress({
        action: 'progress',
        ownerType: 'user',
        ownerId: 'user-1',
        routerId: 'router-1',
      })
    ).resolves.toMatchObject({
      ok: false,
      status: 503,
      error: { message: 'Benchmark database is temporarily overloaded; retry shortly.' },
      retryAfterSeconds: 7,
    });
  });

  it('posts custom router status batches to the batch endpoint', async () => {
    const context = {
      ownerType: 'org',
      ownerId: 'org-1',
      baseRouter: 'efficient',
      entries: [],
      clientEvalEntryKeys: [],
    } as never;
    const body = { results: [{ ok: false, error: 'benchmark config not set' }] };
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => body,
    });

    await expect(getCustomRouterStatusesBatch([context])).resolves.toEqual({ status: 200, body });
    expect(mockFetch).toHaveBeenCalledWith(
      'https://benchmark-worker.example.com/admin/custom-router-status-batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ requests: [context] }),
      })
    );
  });
});
