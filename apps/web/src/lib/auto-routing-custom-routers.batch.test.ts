import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE,
  customRouterEntryKey,
  type CustomRouterDefinition,
  type CustomRouterEntry,
} from '@kilocode/auto-routing-contracts';
import type { User } from '@kilocode/db/schema';
import {
  getCustomRouterStatus,
  getCustomRouterStatusesBatch,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client';
import { listCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { listCustomRoutersCore } from '@/lib/auto-routing-custom-routers';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-benchmark-admin-client', () => ({
  getCustomRouterStatus: jest.fn(),
  getCustomRouterStatusesBatch: jest.fn(),
  getPlatformMeasurements: jest.fn(),
  lookupCustomRouterBlockedModels: jest.fn(),
  pausePoolBenchmark: jest.fn(),
  requestPaidBenchmarkQuote: jest.fn(),
  startPaidBenchmark: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listCustomRouters: jest.fn(),
  customRouterOwnerCondition: jest.fn(),
  findCustomRouter: jest.fn(),
  toCustomRouterDefinition: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), trpcMiddleware: jest.fn() }));

const mockedListRouters = jest.mocked(listCustomRouters);
const mockedBatchStatuses = jest.mocked(getCustomRouterStatusesBatch);
const mockedStatus = jest.mocked(getCustomRouterStatus);
const mockedGetOpenRouterModels = jest.mocked(getOpenRouterModelsMetadataFromDatabase);

const SONNET = 'anthropic/claude-sonnet-4';

function definition(slug: string, model = SONNET): CustomRouterDefinition {
  const entries: CustomRouterEntry[] = [{ kind: 'gateway', model }];
  return {
    id: `00000000-0000-0000-0000-00000000000${slug.length}`,
    ownerType: 'user',
    ownerId: 'user-1',
    slug,
    name: slug,
    baseRouter: 'efficient',
    mode: 'cost_per_accuracy',
    entries,
    defaultEntryKey: customRouterEntryKey(entries[0]!),
  };
}

function statusBody(router: CustomRouterDefinition, status: 'missing' | 'ready') {
  return {
    ok: true as const,
    entries: router.entries.map(entry => ({
      key: customRouterEntryKey(entry),
      variants: [
        {
          variant: null,
          status,
          failureReason: null,
          linked: false,
          availability: status === 'ready' ? ('ready' as const) : ('unbenchmarked' as const),
        },
      ],
    })),
  };
}

function context() {
  return {
    user: { id: 'user-1' } as User,
    organization: null,
    headers: new Headers(),
    bearerFamily: 'legacy' as const,
    verifiedOrganizationId: null,
  };
}

beforeEach(() => {
  jest.resetAllMocks();
});

describe('listCustomRoutersCore status batching', () => {
  test('looks up every router with one batch request instead of per-router requests', async () => {
    const first = definition('alpha');
    const second = definition('beta', 'google/gemini-2.5-flash');
    mockedListRouters.mockResolvedValue([first, second]);
    mockedBatchStatuses.mockResolvedValue({
      status: 200,
      body: { results: [statusBody(first, 'missing'), statusBody(second, 'ready')] },
    });

    const listed = await listCustomRoutersCore(context());

    expect(mockedBatchStatuses).toHaveBeenCalledTimes(1);
    expect(mockedBatchStatuses).toHaveBeenCalledWith([
      {
        ownerType: 'user',
        ownerId: 'user-1',
        baseRouter: 'efficient',
        entries: first.entries,
        clientEvalEntryKeys: [],
        routerId: first.id,
      },
      {
        ownerType: 'user',
        ownerId: 'user-1',
        baseRouter: 'efficient',
        entries: second.entries,
        clientEvalEntryKeys: [],
        routerId: second.id,
      },
    ]);
    expect(mockedStatus).not.toHaveBeenCalled();
    expect(listed.routers.map(router => router.entries[0]?.variants[0]?.status)).toEqual([
      'missing',
      'ready',
    ]);
  });

  test('propagates each router paused benchmark summary from the batch response', async () => {
    const first = definition('alpha');
    const second = definition('beta', 'google/gemini-2.5-flash');
    mockedListRouters.mockResolvedValue([first, second]);
    mockedBatchStatuses.mockResolvedValue({
      status: 200,
      body: {
        results: [
          {
            ...statusBody(first, 'missing'),
            pausedBenchmark: { reason: 'insufficient funds', pausedModels: [SONNET] },
          },
          { ...statusBody(second, 'ready'), pausedBenchmark: null },
        ],
      },
    });

    const listed = await listCustomRoutersCore(context());

    expect(mockedBatchStatuses).toHaveBeenCalledWith([
      expect.objectContaining({ routerId: first.id }),
      expect.objectContaining({ routerId: second.id }),
    ]);
    expect(listed.routers[0]?.pausedBenchmark).toEqual({
      reason: 'insufficient funds',
      pausedModels: [SONNET],
    });
    expect(listed.routers[1]?.pausedBenchmark).toBeNull();
  });

  test('omits pausedBenchmark when an older Worker response does not include it', async () => {
    const first = definition('alpha');
    mockedListRouters.mockResolvedValue([first]);
    mockedStatus.mockResolvedValue({ status: 200, body: statusBody(first, 'missing') });

    const listed = await listCustomRoutersCore(context());

    expect(listed.routers[0]).not.toHaveProperty('pausedBenchmark');
  });

  test('falls back to per-router status on a 404 batch response', async () => {
    const first = definition('alpha');
    const second = definition('beta', 'google/gemini-2.5-flash');
    mockedListRouters.mockResolvedValue([first, second]);
    mockedBatchStatuses.mockResolvedValue({ status: 404, body: { error: 'not found' } });
    mockedStatus.mockImplementation(async request => ({
      status: 200,
      body: { entries: statusBody({ ...first, entries: request.entries }, 'ready').entries },
    }));

    const listed = await listCustomRoutersCore(context());

    expect(mockedBatchStatuses).toHaveBeenCalledTimes(1);
    expect(mockedStatus).toHaveBeenCalledTimes(2);
    expect(listed.routers.every(router => router.entries[0]?.variants[0]?.status === 'ready')).toBe(
      true
    );
  });

  test('isolates a failed batch item to its own router and keeps the others intact', async () => {
    const first = definition('alpha');
    const second = definition('beta', 'google/gemini-2.5-flash');
    mockedListRouters.mockResolvedValue([first, second]);
    mockedBatchStatuses.mockResolvedValue({
      status: 200,
      body: {
        results: [
          { ok: false, error: 'benchmark config not set for the efficient router' },
          statusBody(second, 'ready'),
        ],
      },
    });

    const listed = await listCustomRoutersCore(context());

    expect(listed.routers[0]?.entries[0]?.variants).toEqual([]);
    expect(listed.routers[1]?.entries[0]?.variants[0]?.status).toBe('ready');
  });

  test('skips a router whose stored entries fail context validation without failing the list', async () => {
    const invalid = definition('bad');
    invalid.entries = [
      { kind: 'gateway', model: SONNET },
      { kind: 'gateway', model: SONNET },
    ];
    const valid = definition('good', 'google/gemini-2.5-flash');
    mockedListRouters.mockResolvedValue([invalid, valid]);
    mockedBatchStatuses.mockResolvedValue({
      status: 200,
      body: { results: [statusBody(valid, 'ready')] },
    });

    const listed = await listCustomRoutersCore(context());

    expect(mockedBatchStatuses).toHaveBeenCalledWith([
      expect.objectContaining({
        routerId: valid.id,
        entries: valid.entries,
      }),
    ]);
    expect(listed.routers[0]?.entries.map(entry => entry.variants)).toEqual([[], []]);
    expect(listed.routers[1]?.entries[0]?.variants[0]?.status).toBe('ready');
  });

  test('resolves unique alias ids once from cached gateway metadata', async () => {
    const first = definition('alpha', '~vendor/model-latest');
    const second = definition('beta', '~vendor/model-latest');
    mockedListRouters.mockResolvedValue([first, second]);
    mockedBatchStatuses.mockResolvedValue({
      status: 200,
      body: { results: [statusBody(first, 'ready'), statusBody(second, 'ready')] },
    });
    mockedGetOpenRouterModels.mockResolvedValue({
      '~vendor/model-latest': {
        id: '~vendor/model-latest',
        alias_target: { slug: 'vendor/model-2' },
      },
    } as unknown as GatewayModelMap);

    const listed = await listCustomRoutersCore(context());

    expect(mockedGetOpenRouterModels).toHaveBeenCalledTimes(1);
    expect(listed.aliasTargets).toEqual({ '~vendor/model-latest': 'vendor/model-2' });
  });

  test('starts alias target resolution before router statuses settle', async () => {
    const first = definition('alpha', '~vendor/model-latest');
    mockedListRouters.mockResolvedValue([first]);
    let resolveStatus!: (value: Awaited<ReturnType<typeof getCustomRouterStatus>>) => void;
    mockedStatus.mockReturnValue(
      new Promise(resolve => {
        resolveStatus = resolve;
      })
    );
    let markMetadataRequested!: () => void;
    const metadataRequested = new Promise<void>(resolve => {
      markMetadataRequested = resolve;
    });
    mockedGetOpenRouterModels.mockImplementation(async () => {
      markMetadataRequested();
      return {
        '~vendor/model-latest': {
          id: '~vendor/model-latest',
          alias_target: { slug: 'vendor/model-2' },
        },
      } as unknown as GatewayModelMap;
    });

    const listing = listCustomRoutersCore(context());
    let metadataTimeout!: ReturnType<typeof setTimeout>;
    await Promise.race([
      metadataRequested,
      new Promise<never>((_, reject) => {
        metadataTimeout = setTimeout(
          () => reject(new Error('metadata lookup waited for status')),
          1000
        );
      }),
    ]);
    clearTimeout(metadataTimeout);
    resolveStatus({ status: 200, body: statusBody(first, 'ready') });

    const listed = await listing;
    expect(listed.aliasTargets).toEqual({ '~vendor/model-latest': 'vendor/model-2' });
  });

  test('omits aliasTargets without reading gateway metadata when no alias entries exist', async () => {
    const first = definition('alpha');
    mockedListRouters.mockResolvedValue([first]);
    mockedStatus.mockResolvedValue({ status: 200, body: statusBody(first, 'ready') });

    const listed = await listCustomRoutersCore(context());

    expect(mockedGetOpenRouterModels).not.toHaveBeenCalled();
    expect(listed).not.toHaveProperty('aliasTargets');
  });

  test('omits aliasTargets without failing the list when gateway metadata is unavailable', async () => {
    const first = definition('alpha', '~vendor/model-latest');
    mockedListRouters.mockResolvedValue([first]);
    mockedStatus.mockResolvedValue({ status: 200, body: statusBody(first, 'ready') });
    mockedGetOpenRouterModels.mockRejectedValue(new Error('metadata unavailable'));

    const listed = await listCustomRoutersCore(context());

    expect(listed.routers).toHaveLength(1);
    expect(listed).not.toHaveProperty('aliasTargets');
  });

  test('chunks multi-router listings by the batch size bound', async () => {
    const routers = Array.from({ length: MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE + 1 }, (_, index) =>
      definition(`r${index}`)
    );
    mockedListRouters.mockResolvedValue(routers);
    mockedBatchStatuses.mockImplementation(async requests => ({
      status: 200,
      body: {
        results: requests.map(request => ({
          ok: true as const,
          entries: request.entries.map(entry => ({
            key: customRouterEntryKey(entry),
            variants: [],
          })),
        })),
      },
    }));

    const listed = await listCustomRoutersCore(context());

    expect(listed.routers).toHaveLength(MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE + 1);
    expect(mockedBatchStatuses).toHaveBeenCalledTimes(2);
    expect(mockedBatchStatuses.mock.calls.map(([requests]) => requests.length)).toEqual([
      MAX_CUSTOM_ROUTER_STATUS_BATCH_SIZE,
      1,
    ]);
  });
});
