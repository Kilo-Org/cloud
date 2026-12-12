import { TAXONOMY_ROUTE_KEYS, type RoutingTable } from '@kilocode/auto-routing-contracts';
import { installAutoRoutingSender } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-sender';
import { getSavingsBenchmark } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-savings-benchmark';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  AUTO_ROUTING_BENCHMARK_WORKER_URL: 'https://benchmark.example.com',
}));

const mockFetch = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const originalFetch = global.fetch;

function table(): RoutingTable {
  return {
    version: 'published-v1',
    generatedAt: '2026-11-26T00:00:00Z',
    minAccuracy: 0.8,
    switchCostFactor: 3,
    bestAccuracySwitchThreshold: 0.05,
    source: 'benchmark',
    routes: {
      'implementation/code_generation': [
        {
          model: 'vendor/model',
          variant: 'high',
          accuracy: 0.875,
          avgCostUsd: 0.012,
          estimatedRequestCostUsd: 99,
          meetsThreshold: true,
        },
        {
          model: 'vendor/model',
          variant: 'low',
          accuracy: 0.625,
          avgCostUsd: 0.003,
          meetsThreshold: false,
        },
        { model: 'vendor/free', accuracy: 0, avgCostUsd: 0, meetsThreshold: false },
      ],
      'debugging/bug_fixing': [
        {
          model: 'vendor/model',
          variant: 'high',
          accuracy: 0.75,
          avgCostUsd: 0.02,
          meetsThreshold: false,
        },
      ],
    },
  };
}

function respond(body: unknown, status = 200) {
  mockFetch.mockResolvedValue(Response.json(body, { status }));
}

beforeEach(() => {
  mockFetch.mockReset();
  global.fetch = mockFetch;
  // The benchmark Worker admits only its scoped STS token, so the sender supplies one.
  installAutoRoutingSender(async () => ({ kind: 'sts', authorization: 'Bearer fixture-sts' }));
});
afterEach(() => {
  globalThis.__kilocodeAutoRoutingSender = undefined;
});
afterAll(() => {
  global.fetch = originalFetch;
});

it.each(['efficient', 'frontier'] as const)(
  'reads the published %s snapshot with measured costs and partial scores',
  async router => {
    respond({ table: table(), publishedAt: '2026-11-27T00:00:00Z' });
    const result = await getSavingsBenchmark(router);
    expect(result).toMatchObject({
      router,
      version: 'published-v1',
      minAccuracy: 0.8,
      publishedAt: '2026-11-27T00:00:00Z',
    });
    expect(result?.subtasks['implementation/code_generation']).toEqual([
      { model: 'vendor/model', variant: 'high', accuracy: 0.875, avgCostUsd: 0.012 },
      { model: 'vendor/model', variant: 'low', accuracy: 0.625, avgCostUsd: 0.003 },
      { model: 'vendor/free', variant: null, accuracy: 0, avgCostUsd: 0 },
    ]);
    expect(result?.subtasks['debugging/bug_fixing']).toEqual([
      { model: 'vendor/model', variant: 'high', accuracy: 0.75, avgCostUsd: 0.02 },
    ]);
    expect(mockFetch).toHaveBeenCalledWith(
      `https://benchmark.example.com/admin/routing-table?router=${router}`,
      {
        method: 'GET',
        signal: expect.any(AbortSignal),
        redirect: 'error',
        headers: { authorization: 'Bearer fixture-sts' },
      }
    );
  }
);

it('returns null before the first publication', async () => {
  respond({ table: null, publishedAt: null });
  await expect(getSavingsBenchmark()).resolves.toBeNull();
});

it('marks absent subtask measurements with empty lists', async () => {
  respond({ table: table(), publishedAt: null });
  const result = await getSavingsBenchmark();
  expect(Object.keys(result?.subtasks ?? {})).toEqual(TAXONOMY_ROUTE_KEYS);
  expect(result?.subtasks['implementation/test_creation']).toEqual([]);
});

it('normalizes a legacy reasoning effort without merging variants', async () => {
  const legacy = table();
  legacy.routes['implementation/code_generation'] = [
    {
      model: 'vendor/legacy',
      reasoningEffort: 'high',
      accuracy: 0.5,
      avgCostUsd: 0.1,
      meetsThreshold: false,
    },
  ];
  respond({ table: legacy, publishedAt: null });
  expect((await getSavingsBenchmark())?.subtasks['implementation/code_generation'][0]).toEqual({
    model: 'vendor/legacy',
    variant: 'high',
    accuracy: 0.5,
    avgCostUsd: 0.1,
  });
});

it('reads a new publication on the next report', async () => {
  respond({ table: table(), publishedAt: null });
  expect((await getSavingsBenchmark())?.version).toBe('published-v1');
  respond({ table: { ...table(), version: 'published-v2', minAccuracy: 0.9 }, publishedAt: null });
  expect(await getSavingsBenchmark()).toMatchObject({ version: 'published-v2', minAccuracy: 0.9 });
});

it.each([null, undefined, -1, '0.01'])(
  'rejects invalid measured cost %s instead of inventing a zero',
  async cost => {
    const invalid = table();
    respond({
      table: {
        ...invalid,
        routes: {
          'implementation/code_generation': [
            { ...invalid.routes['implementation/code_generation'][0], avgCostUsd: cost },
          ],
        },
      },
      publishedAt: null,
    });
    await expect(getSavingsBenchmark()).rejects.toThrow(
      expect.objectContaining({
        name: 'ZodError',
        issues: expect.arrayContaining([
          expect.objectContaining({ path: expect.arrayContaining(['avgCostUsd']) }),
        ]),
      })
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  }
);

it('distinguishes a failed origin from missing benchmark coverage', async () => {
  respond({ error: 'unavailable' }, 503);
  await expect(getSavingsBenchmark()).rejects.toThrow(
    'Savings benchmark unavailable for efficient (status 503)'
  );
});

it('propagates a bounded read timeout', async () => {
  mockFetch.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
  await expect(getSavingsBenchmark()).rejects.toThrow('timed out');
});
