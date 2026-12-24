// The shared auto-routing clients against an installed sender: which route family (and so which
// scope) every call names, what a process without a sender sends, and how each client answers a
// missing token or a spent deadline. Do not import `jest` from '@jest/globals': the SWC transform
// hoists these `jest.mock` calls only with the global `jest`.
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  AUTO_ROUTING_WORKER_URL: 'https://auto-routing.kiloapps.io',
  AUTO_ROUTING_BENCHMARK_WORKER_URL: 'https://auto-routing-benchmark.kiloapps.io',
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
  AUTO_ROUTING_PRODUCTION_ORIGIN,
  BENCHMARK_ALIAS_PROMOTION_PATH,
  CUSTOM_ROUTER_BLOCKED_MODELS_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_STATUS_BATCH_PATH,
  CUSTOM_ROUTER_STATUS_PATH,
  CUSTOM_ROUTER_TABLE_PATH,
  CUSTOM_ROUTER_TABLE_VERSION_PATH,
  PAID_BENCHMARK_ADMIN_PATH,
  PAID_BENCHMARK_ADMIN_PAUSE_PATH,
  PAID_BENCHMARK_ADMIN_PROGRESS_PATH,
  PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH,
  PAID_BENCHMARK_PATH,
  PLATFORM_MEASUREMENTS_PATH,
} from '@kilocode/auto-routing-contracts';
import type {
  AliasPromotionRequest,
  AutoRoutingModeOwnerQuery,
  BenchmarkConfig,
  BenchmarkPair,
  BenchmarkQueueSelector,
  CustomRouterBenchmarkContext,
  CustomRouterBlockedModelsRequest,
  CustomRouterReference,
  PaidBenchmarkWorkerRequest,
  UpdateAutoRoutingModeRequest,
} from '@kilocode/auto-routing-contracts';
import { isAutoRoutingReceiverOrigin } from './auto-routing-sender';
import type {
  AutoRoutingCredential,
  AutoRoutingSender,
  AutoRoutingSenderRoute,
} from './auto-routing-sender';
import {
  AUTO_ROUTING_RECEIVER_PRODUCTION_ORIGINS,
  AUTO_ROUTING_SENDER_ROUTES,
} from './auto-routing-sender-routes';
import { AUTO_ROUTING_SENDER_SCOPES } from './auto-routing-sender-scopes';
import type { EfficientDecisionParams } from './auto-routing-decision';

/**
 * The receivers' `GOVERNED_ROUTES`, copied from `services/auto-routing/src/auth.ts` and
 * `services/auto-routing-benchmark/src/auth.ts` on origin/igor/sts-rcv-auto-routing (#13110), each
 * family written as the sender route that names its scope. A `:name` segment matches one segment.
 */
const AUTO_ROUTING_GOVERNED_ROUTES: readonly [string, string, AutoRoutingSenderRoute][] = [
  ['GET', '/admin/classifier-model', 'adminRead'],
  ['PUT', '/admin/classifier-model', 'adminWrite'],
  ['GET', '/admin/routing-mode', 'adminRead'],
  ['PUT', '/admin/routing-mode', 'adminWrite'],
  ['GET', '/admin/classifier-analytics', 'adminRead'],
  ['POST', '/decide', 'decide'],
];
const BENCHMARK_GOVERNED_ROUTES: readonly [string, string, AutoRoutingSenderRoute][] = [
  ['GET', '/admin/routing-table', 'benchmarkRoutingTablesRead'],
  ['GET', '/admin/classifier-winner', 'benchmarkRoutingTablesRead'],
  ['POST', CUSTOM_ROUTER_TABLE_PATH, 'benchmarkRoutingTablesRead'],
  ['POST', CUSTOM_ROUTER_TABLE_VERSION_PATH, 'benchmarkRoutingTablesRead'],
  ['POST', CUSTOM_ROUTER_EPOCH_PATH, 'benchmarkRoutingTablesRead'],

  ['GET', '/admin/config', 'benchmarkAdminRead'],
  ['GET', PLATFORM_MEASUREMENTS_PATH, 'benchmarkAdminRead'],
  ['GET', '/admin/scheduler-config', 'benchmarkAdminRead'],
  ['GET', '/admin/runs', 'benchmarkAdminRead'],
  ['GET', '/admin/runs/:runId/summaries', 'benchmarkAdminRead'],
  ['GET', '/admin/registry', 'benchmarkAdminRead'],
  ['GET', PAID_BENCHMARK_ADMIN_PATH, 'benchmarkAdminRead'],
  ['GET', PAID_BENCHMARK_ADMIN_PROGRESS_PATH, 'benchmarkAdminRead'],
  ['POST', CUSTOM_ROUTER_STATUS_PATH, 'benchmarkAdminRead'],
  ['POST', CUSTOM_ROUTER_STATUS_BATCH_PATH, 'benchmarkAdminRead'],
  ['POST', CUSTOM_ROUTER_BLOCKED_MODELS_PATH, 'benchmarkAdminRead'],
  ['POST', PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH, 'benchmarkAdminRead'],
  ['POST', '/admin/profiles/status', 'benchmarkAdminRead'],
  ['POST', '/admin/custom-routing-table', 'benchmarkAdminRead'],

  ['PUT', '/admin/config', 'benchmarkAdminWrite'],
  ['PUT', '/admin/scheduler-config', 'benchmarkAdminWrite'],
  ['POST', '/admin/runs', 'benchmarkAdminWrite'],
  ['POST', '/admin/runs/:runId/cancel', 'benchmarkAdminWrite'],
  ['POST', '/admin/registry/refresh', 'benchmarkAdminWrite'],
  ['POST', '/admin/registry/readmit', 'benchmarkAdminWrite'],
  ['POST', '/admin/registry/requeue', 'benchmarkAdminWrite'],
  ['POST', '/admin/registry/requeue-immediate', 'benchmarkAdminWrite'],
  ['POST', '/admin/registry/remeasure-prompt-transport', 'benchmarkAdminWrite'],
  ['POST', '/admin/debug-cli', 'benchmarkAdminWrite'],
  ['POST', '/admin/profiles/register', 'benchmarkAdminWrite'],
  ['POST', '/admin/profiles/subscriptions', 'benchmarkAdminWrite'],
  ['POST', BENCHMARK_ALIAS_PROMOTION_PATH, 'benchmarkAdminWrite'],
  ['POST', PAID_BENCHMARK_ADMIN_PAUSE_PATH, 'benchmarkAdminWrite'],
  ['POST', PAID_BENCHMARK_PATH, 'benchmarkAdminWrite'],
];

function governedRoute(method: string, url: URL): AutoRoutingSenderRoute | undefined {
  const table =
    url.host === 'auto-routing-benchmark.kiloapps.io'
      ? BENCHMARK_GOVERNED_ROUTES
      : AUTO_ROUTING_GOVERNED_ROUTES;
  const actual = url.pathname.split('/');
  return table.find(([routeMethod, pattern]) => {
    const expected = pattern.split('/');
    return (
      routeMethod === method &&
      expected.length === actual.length &&
      expected.every((segment, index) =>
        segment.startsWith(':') ? actual[index] !== '' : segment === actual[index]
      )
    );
  })?.[2];
}

// Every client here calls `fetch` with a string URL.
const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();
const nativeFetch = globalThis.fetch;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    INTERNAL_API_SECRET: 'legacy-internal-secret',
  });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => Response.json({ error: 'x' }, { status: 404 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = nativeFetch;
  globalThis.__kilocodeAutoRoutingSender = undefined;
  jest.restoreAllMocks();
});

/** Fresh modules, so the "no sender" report starts over in each test. */
async function loadClients(sender?: AutoRoutingSender) {
  jest.resetModules();
  const contract = await import('./auto-routing-sender');
  if (sender) contract.installAutoRoutingSender(sender);
  return {
    admin: await import('./auto-routing-admin-client'),
    benchmark: await import('./auto-routing-benchmark-admin-client'),
    decision: await import('./auto-routing-decision'),
    adminFetch: await import('./worker-admin-fetch'),
  };
}

const decideParams: EfficientDecisionParams = {
  apiKind: 'chat_completions',
  body: { model: 'kilo-auto/efficient', messages: [{ role: 'user', content: 'Fix the bug.' }] },
  requestedModel: 'kilo-auto/efficient',
  providerHints: { provider: null, providerOptions: null },
  bodyBytes: 64,
  userId: 'user-1',
  organizationId: null,
  sessionId: null,
  machineId: null,
  clientRequestId: null,
  mode: null,
  userAgent: null,
  feature: null,
  parentSessionId: null,
};

function senderAnswering(credential: AutoRoutingCredential): AutoRoutingSender {
  return async () => credential;
}

const modeOwner: AutoRoutingModeOwnerQuery = { ownerType: 'user', ownerId: 'user-1' };
const modeUpdate: UpdateAutoRoutingModeRequest = { ...modeOwner, mode: null };
const benchmarkConfig: BenchmarkConfig = {
  router: 'efficient',
  classifierModels: ['classifier/model'],
  deciderModels: [{ id: 'decider/model' }],
  minAccuracy: 0.7,
  accuracyNoiseBand: 0.05,
  benchmarkUserId: null,
  benchmarkOrgId: null,
  productionTokenProfile: null,
  switchHorizonTurns: null,
  updatedAt: null,
  updatedBy: null,
};
const benchmarkPair: BenchmarkPair = { model: 'm', variant: null };
const queueSelector: BenchmarkQueueSelector = 'both';
const customRouterContext: CustomRouterBenchmarkContext = {
  ownerType: 'org',
  ownerId: 'org-1',
  baseRouter: 'efficient',
  entries: [{ kind: 'gateway', model: 'm' }],
  clientEvalEntryKeys: [],
};
const customRouterReference: CustomRouterReference = { scope: 'org', slug: 'team' };
const blockedModelsRequest: CustomRouterBlockedModelsRequest = {
  router: 'efficient',
  models: ['m'],
};
const paidRef = {
  ownerType: 'org' as const,
  ownerId: 'org-1',
  routerId: '00000000-0000-4000-8000-000000000001',
};
const paidPlan = {
  ...paidRef,
  poolSlug: 'team',
  poolVersion: 'v1',
  context: customRouterContext,
};
const paidQuoteRequest: Extract<PaidBenchmarkWorkerRequest, { action: 'quote' }> = {
  action: 'quote',
  ...paidPlan,
};
const paidStartRequest: Extract<PaidBenchmarkWorkerRequest, { action: 'start' }> = {
  action: 'start',
  ...paidPlan,
  quoteId: '00000000-0000-4000-8000-000000000003',
  actorUserId: 'user-1',
};
const paidProgressRequest: Extract<PaidBenchmarkWorkerRequest, { action: 'progress' }> = {
  action: 'progress',
  ...paidRef,
};
const paidPauseRequest: Extract<PaidBenchmarkWorkerRequest, { action: 'pause' }> = {
  action: 'pause',
  ...paidRef,
};
const aliasPromotionToken = '00000000-0000-4000-8000-000000000002';
const acquireAliasPromotionRequest: Extract<AliasPromotionRequest, { action: 'acquire' }> = {
  action: 'acquire',
  token: aliasPromotionToken,
  models: ['m'],
};
const releaseAliasPromotionRequest: Extract<AliasPromotionRequest, { action: 'release' }> = {
  action: 'release',
  token: aliasPromotionToken,
};

describe('every admin call names the route family its receiver governs', () => {
  it('pins each call to the scope family of GOVERNED_ROUTES', async () => {
    let lastRoute: AutoRoutingSenderRoute | undefined;
    const { admin, benchmark } = await loadClients(async route => {
      lastRoute = route;
      return { kind: 'sts', authorization: 'Bearer admin-test-sts' };
    });
    const named: { method: string; url: URL; route: AutoRoutingSenderRoute | undefined }[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      named.push({ method: init?.method ?? 'GET', url: new URL(url), route: lastRoute });
      // The readmit call answers 200 so its 404 fallback does not add a second request:
      // this test pins one route family per logical call.
      if (url.includes('/admin/registry/readmit')) {
        return Response.json({ refreshed: [], unavailable: [], skipped: [] });
      }
      return Response.json({ error: 'x' }, { status: 404 });
    });
    const context = customRouterContext;
    const paid = paidRef;

    const calls: (() => Promise<unknown>)[] = [
      () => admin.getAutoRoutingClassifierModel(),
      () => admin.updateAutoRoutingClassifierModel({ model: null }),
      () => admin.getAutoRoutingClassifierAnalytics('7d'),
      () => admin.getAutoRoutingMode(modeOwner),
      () => admin.updateAutoRoutingMode(modeUpdate),
      () => benchmark.getBenchmarkConfig('efficient'),
      () => benchmark.updateBenchmarkConfig(benchmarkConfig, 'a@kilocode.ai'),
      () => benchmark.getBenchmarkSchedulerConfig(),
      () =>
        benchmark.updateBenchmarkSchedulerConfig(
          { modelConcurrency: null, slots: null },
          'a@kilocode.ai'
        ),
      () => benchmark.listBenchmarkRuns(),
      () => benchmark.getBenchmarkRunSummaries('run-1'),
      () => benchmark.startBenchmarkRun('classifier', false, queueSelector),
      () => benchmark.getBenchmarkRegistry(),
      () => benchmark.requeueBenchmarkRegistry(queueSelector),
      () => benchmark.readmitBenchmarkProfile(benchmarkPair),
      () => benchmark.getBenchmarkRoutingTable('efficient'),
      () =>
        benchmark.registerOwnerBenchmarkProfiles({
          router: 'efficient',
          ownerType: 'org',
          ownerId: 'org-1',
          entries: [],
        }),
      () => benchmark.getCustomRouterStatus(context),
      () => benchmark.getCustomRouterStatusesBatch([context]),
      () => benchmark.getCustomRouterTable(context),
      () => benchmark.lookupCustomRouterBlockedModels(blockedModelsRequest).catch(() => null),
      () => benchmark.requestPaidBenchmarkQuote(paidQuoteRequest),
      () => benchmark.startPaidBenchmark(paidStartRequest),
      () => benchmark.getPaidBenchmarkProgress(paidProgressRequest),
      () => benchmark.pausePaidBenchmark(paidPauseRequest),
      () => benchmark.pausePoolBenchmark(paid),
      () => benchmark.getPlatformMeasurements('efficient'),
      () => benchmark.cancelBenchmarkRun('run-1'),
      () => benchmark.listPaidBenchmarkAdminRequests({ router: 'efficient' }),
      () => benchmark.getPaidBenchmarkAdminProgress('request-1'),
      () => benchmark.pausePaidBenchmarkAdminRequest('request-1'),
      () => benchmark.getPaidBenchmarkAdminRoutingTable('request-1'),
      () => benchmark.acquireAliasPromotion(acquireAliasPromotionRequest),
      () => benchmark.releaseAliasPromotion(releaseAliasPromotionRequest),
    ];
    for (const call of calls) await call();

    expect(named).toHaveLength(calls.length);
    for (const { method, url, route } of named) {
      expect({ method, path: url.pathname, route }).toEqual({
        method,
        path: url.pathname,
        route: governedRoute(method, url),
      });
    }
  });
});

describe('a process without an installed sender', () => {
  it('sends nothing, and logs once: both receivers admit only their scoped token', async () => {
    const { admin, benchmark, decision } = await loadClients();

    await expect(benchmark.getBenchmarkConfig('efficient')).resolves.toMatchObject({
      status: 500,
    });
    await expect(admin.getAutoRoutingClassifierModel()).resolves.toMatchObject({ status: 500 });
    await expect(
      decision.fetchEfficientAutoDecision(decideParams, { onError: () => {} })
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
  });
});

describe('the clients without a token', () => {
  const tokenUnavailable = senderAnswering({ kind: 'unavailable', reason: 'token_unavailable' });

  it('answers an admin call 503 and sends nothing', async () => {
    const { benchmark, adminFetch } = await loadClients(tokenUnavailable);

    await expect(benchmark.getBenchmarkConfig('efficient')).resolves.toEqual({
      status: 503,
      body: { error: adminFetch.WORKER_TOKEN_UNAVAILABLE_ERROR },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 504 when its own deadline ended the wait for a token', async () => {
    jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => AbortSignal.abort(new DOMException('spent', 'TimeoutError')));
    const { benchmark } = await loadClients(tokenUnavailable);

    await expect(benchmark.getBenchmarkConfig('efficient')).resolves.toEqual({
      status: 504,
      body: { error: 'Worker request timed out' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws the caller's abort when the caller's signal ended the wait", async () => {
    const { benchmark } = await loadClients(tokenUnavailable);
    const controller = new AbortController();
    const reason = new DOMException('caller left', 'AbortError');
    controller.abort(reason);

    await expect(benchmark.getBenchmarkRoutingTable('efficient', controller.signal)).rejects.toBe(
      reason
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 500 for a refused configuration', async () => {
    const { benchmark } = await loadClients(
      senderAnswering({ kind: 'unavailable', reason: 'misconfigured' })
    );

    await expect(benchmark.getBenchmarkConfig('efficient')).resolves.toEqual({
      status: 500,
      body: { error: 'Auto routing benchmark worker is not configured' },
    });
  });

  it('answers a paid request 503 token_unavailable, or 504 timeout past its deadline', async () => {
    const fresh = await loadClients(tokenUnavailable);

    await expect(fresh.benchmark.requestPaidBenchmarkQuote(paidQuoteRequest)).resolves.toEqual({
      ok: false,
      status: 503,
      error: {
        code: 'token_unavailable',
        message: fresh.adminFetch.WORKER_TOKEN_UNAVAILABLE_ERROR,
      },
    });

    jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => AbortSignal.abort(new DOMException('spent', 'TimeoutError')));
    const spent = await loadClients(tokenUnavailable);
    await expect(
      spent.benchmark.requestPaidBenchmarkQuote(paidQuoteRequest)
    ).resolves.toMatchObject({
      ok: false,
      status: 504,
      error: { code: 'timeout' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers a profile registration 503, or throws past its deadline', async () => {
    const request = {
      router: 'efficient' as const,
      ownerType: 'org' as const,
      ownerId: 'org-1',
      entries: [],
    };
    const { benchmark, adminFetch } = await loadClients(tokenUnavailable);

    await expect(
      benchmark.registerOwnerBenchmarkProfiles(request, new AbortController().signal)
    ).resolves.toEqual({
      ok: false,
      status: 503,
      error: { error: adminFetch.WORKER_TOKEN_UNAVAILABLE_ERROR },
    });
    const spent = AbortSignal.abort(new DOMException('spent', 'TimeoutError'));
    await expect(benchmark.registerOwnerBenchmarkProfiles(request, spent)).rejects.toBe(
      spent.reason
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pins every route to one receiver, production origin, and STS scope', () => {
    const routes: AutoRoutingSenderRoute[] = [
      'decide',
      'adminRead',
      'adminWrite',
      'benchmarkRoutingTablesRead',
      'benchmarkAdminRead',
      'benchmarkAdminWrite',
    ];
    expect(Object.keys(AUTO_ROUTING_SENDER_ROUTES).sort()).toEqual([...routes].sort());
    for (const route of routes) {
      const entry = AUTO_ROUTING_SENDER_ROUTES[route];
      expect(entry.receiver).toBe(
        route.startsWith('benchmark') ? 'auto-routing-benchmark' : 'auto-routing'
      );
      expect(entry.productionOrigin).toBe(AUTO_ROUTING_RECEIVER_PRODUCTION_ORIGINS[entry.receiver]);
      expect(entry.scope).toBe(AUTO_ROUTING_SENDER_SCOPES[route]);
    }
  });

  it('validates production destinations against the shared origin constants', () => {
    expect(AUTO_ROUTING_PRODUCTION_ORIGIN).toBe('https://auto-routing.kiloapps.io');
    expect(AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN).toBe(
      'https://auto-routing-benchmark.kiloapps.io'
    );
    expect(
      isAutoRoutingReceiverOrigin(
        'decide',
        new URL('https://auto-routing.kiloapps.io/decide'),
        'production'
      )
    ).toBe(true);
    expect(
      isAutoRoutingReceiverOrigin(
        'benchmarkAdminRead',
        new URL('https://auto-routing-benchmark.kiloapps.io/admin/config'),
        'production'
      )
    ).toBe(true);
    expect(
      isAutoRoutingReceiverOrigin(
        'benchmarkAdminRead',
        new URL('https://auto-routing.kiloapps.io/admin/config'),
        'production'
      )
    ).toBe(false);
  });

  it('leaves the decide worker uncalled and reports a failure reason once', async () => {
    const onError = jest.fn();
    const { decision } = await loadClients(tokenUnavailable);

    await expect(
      decision.fetchEfficientAutoDecision(decideParams, { onError })
    ).resolves.toBeNull();
    await expect(
      decision.fetchCustomRouterDecision(
        { ...decideParams, customRouter: customRouterReference },
        { onError }
      )
    ).resolves.toEqual({ kind: 'unavailable' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('Efficient auto decision credential unavailable', {
      error: 'token_unavailable',
    });
  });
});
