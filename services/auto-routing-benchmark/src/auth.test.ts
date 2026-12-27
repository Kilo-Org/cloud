import type * as AutoRoutingContracts from '@kilocode/auto-routing-contracts';
import {
  AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN,
  BENCHMARK_CASE_ADMIT_PATH,
  benchmarkAdminRunCancelPath,
  benchmarkAdminRunSummariesPath,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH,
} from '@kilocode/auto-routing-contracts';
import { LOCAL_STS_ISSUER, STS_ISSUERS, STS_SCOPE_REGISTRY } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
  GOVERNED_ROUTES,
  ROUTE_CONTRACTS,
  createAuthMiddleware,
  routeFamily,
  type RouteFamily,
} from './auth';
import type * as AuthModule from './auth';
import type { HonoEnv } from './hono-env';
import { app as workerApp } from './index';
import { stsBinding } from './test-support/sts-bundle';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LEGACY_SECRET = 'legacy-internal-value';
const PRODUCTION = { STS_ENVIRONMENT: 'production' };

/** Main's one item-9 route label, unchanged. */
const COUNTER_ROUTE = 'admin_and_client';

const FAMILY_ROUTE: Record<RouteFamily, { method: string; path: string }> = {
  routingTablesRead: { method: 'GET', path: '/admin/routing-table' },
  adminRead: { method: 'GET', path: '/admin/runs/run-1/summaries' },
  adminWrite: { method: 'POST', path: '/admin/runs/run-1/cancel' },
  caseAdmit: { method: 'POST', path: BENCHMARK_CASE_ADMIT_PATH },
  clientEval: { method: 'POST', path: CUSTOM_ROUTER_EVAL_PLAN_PATH },
};
const FAMILY_WORKLOAD: Record<RouteFamily, string> = {
  routingTablesRead: 'auto-routing',
  adminRead: 'web',
  adminWrite: 'web',
  caseAdmit: 'ai-gateway',
  clientEval: 'auto-routing',
};
const ADMIN_FAMILIES = ['routingTablesRead', 'adminRead', 'adminWrite'] as const;
const CLIENT_EVAL_PATHS = [
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
];

let signer: TestSigner;
let logs: string[];
let fetches: string[];

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  resetInternalAuthObservation();
  logs = [];
  fetches = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      fetches.push(url);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response('unexpected', { status: 599 });
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeEnv(vars: Record<string, string | undefined> = {}, secret = LEGACY_SECRET) {
  const STS = stsBinding({ INTERNAL_API_SECRET: secret });
  const getBundle = vi.spyOn(STS, 'getBundle');
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS,
    ...vars,
  } as unknown as Env;
  return { env, secretReads: () => getBundle.mock.calls.length };
}

/** Every governed route behind a fresh guard. */
function testApp() {
  const hono = new Hono<HonoEnv>();
  hono.use('*', createAuthMiddleware());
  for (const route of GOVERNED_ROUTES) {
    hono.on(route.method, route.path, c => c.json({ ok: true }));
  }
  return hono;
}

async function call(
  hono: Hono<HonoEnv>,
  family: RouteFamily | { method: string; path: string },
  env: Env,
  headers: HeadersInit = {}
) {
  const route = typeof family === 'string' ? FAMILY_ROUTE[family] : family;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  };
  const response = await hono.request(
    `https://auto-routing-benchmark.kiloapps.io${route.path}`,
    { method: route.method, headers },
    env,
    ctx
  );
  await Promise.allSettled(pending);
  return response;
}

/** A service token from `workload` for `family`'s scope, with claim overrides. */
async function token(
  family: RouteFamily,
  overrides: Record<string, unknown> = {},
  workload = FAMILY_WORKLOAD[family]
) {
  return await signToken(signer, {
    ...serviceClaims({
      issuer: ISSUER,
      workload,
      audience: AUTO_ROUTING_BENCHMARK_STS_AUDIENCE,
      scope: ROUTE_CONTRACTS[family].scope,
    }),
    ...overrides,
  });
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

/** The item-9 counter lines written so far, parsed. */
function counterLines() {
  return logs
    .filter(line => line.includes('"kilo_internal_auth"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('POST /internal/case-admit', () => {
  it('uses only this exact method and path', () => {
    expect(routeFamily('POST', BENCHMARK_CASE_ADMIT_PATH)).toBe('caseAdmit');
    expect(routeFamily('GET', BENCHMARK_CASE_ADMIT_PATH)).toBeNull();
    expect(routeFamily('POST', `${BENCHMARK_CASE_ADMIT_PATH}/extra`)).toBeNull();
  });

  it('challenges an unauthenticated request on the real route', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const refused = await call(workerApp, 'caseAdmit', env);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://auto-routing-benchmark.kiloapps.io/.well-known/oauth-protected-resource"'
    );
    expect(secretReads()).toBe(0);
  });

  it('admits only the scoped gateway identity alongside, not instead of, the assignment checks', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(workerApp, 'caseAdmit', env, bearer(await token('caseAdmit')));
    expect(response.status).toBe(400); // Service auth passed; the body still needs validation.
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_admit' } });
    expect(secretReads()).toBe(0);
    expect(counterLines()).toContainEqual(
      expect.objectContaining({ route: 'case_admit', auth: 'sts', caller: 'ai-gateway' })
    );
  });

  it('refuses the shared secret without reading it', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const refused = await call(workerApp, 'caseAdmit', env, bearer(LEGACY_SECRET));
    expect(refused.status).toBe(401);
    expect(secretReads()).toBe(0);
  });

  const wrongTokens: [string, () => Promise<string>, number][] = [
    ['caller', () => token('caseAdmit', {}, 'web'), 403],
    ['scope', () => token('adminRead'), 403],
    ['audience', () => token('caseAdmit', { aud: 'auto-routing' }), 403],
    ['malformed compact token', async () => 'aaaa.bbbb.cccc', 401],
  ];
  it.each(wrongTokens)('refuses the wrong %s', async (_name, make, status) => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    expect((await call(testApp(), 'caseAdmit', env, bearer(await make()))).status).toBe(status);
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
  });

  it.each([
    ['staging', 'staging', 500],
    [undefined, undefined, 500],
  ] as const)('fails closed with STS environment %s', async (_label, environment, status) => {
    const { env } = makeEnv({ STS_ENVIRONMENT: environment });
    const response = await call(testApp(), 'caseAdmit', env, bearer(await token('caseAdmit')));
    expect(response.status).toBe(status);
    expect(fetches).toEqual([]);
  });

  it('publishes every scope usable in each STS environment', async () => {
    const production = makeEnv(PRODUCTION);
    const metadata = await call(
      workerApp,
      { method: 'GET', path: '/.well-known/oauth-protected-resource' },
      production.env
    );
    await expect(metadata.json()).resolves.toMatchObject({
      scopes_supported: Object.values(ROUTE_CONTRACTS).map(contract => contract.scope),
    });

    const development = makeEnv({ STS_ENVIRONMENT: 'development', STS_ISSUER: LOCAL_STS_ISSUER });
    const developmentMetadata = await call(
      workerApp,
      { method: 'GET', path: '/.well-known/oauth-protected-resource' },
      development.env
    );
    await expect(developmentMetadata.json()).resolves.toMatchObject({
      resource: 'http://localhost:8814',
      scopes_supported: Object.values(ROUTE_CONTRACTS)
        .map(contract => contract.scope)
        .filter(scope => scope !== ROUTE_CONTRACTS.caseAdmit.scope),
    });
  });
});

describe('client eval', () => {
  it.each(CLIENT_EVAL_PATHS)('admits the scoped auto-routing token on POST %s', async path => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const route = { method: 'POST', path };
    expect((await call(testApp(), route, env, bearer(await token('clientEval')))).status).toBe(200);
    expect(secretReads()).toBe(0);
    // The one receiver keeps its verifier per isolate, so an earlier test may have warmed it.
    expect(fetches.filter(url => url !== JWKS_URL)).toEqual([]);
  });

  it('refuses the shared secret without reading it', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'clientEval', env, bearer(LEGACY_SECRET));
    expect(response.status).toBe(401);
    expect(secretReads()).toBe(0);
  });

  it('requires the exact scope and workload', async () => {
    const { env } = makeEnv(PRODUCTION);
    const hono = testApp();
    for (const signed of [await token('routingTablesRead'), await token('clientEval', {}, 'web')]) {
      expect((await call(hono, 'clientEval', env, bearer(signed))).status).toBe(403);
    }
  });

  it('opens the real handler and advertises the eval scope', async () => {
    const { env } = makeEnv(PRODUCTION);
    const metadata = await call(
      workerApp,
      { method: 'GET', path: '/.well-known/oauth-protected-resource' },
      env
    );
    await expect(metadata.json()).resolves.toMatchObject({
      scopes_supported: expect.arrayContaining([ROUTE_CONTRACTS.clientEval.scope]),
    });
    const response = await workerApp.request(
      `https://auto-routing-benchmark.kiloapps.io${CUSTOM_ROUTER_EVAL_PLAN_PATH}`,
      { method: 'POST', headers: bearer(await token('clientEval')), body: '{}' },
      env
    );
    expect(response.status).toBe(400);
  });
});

describe('ROUTE_CONTRACTS', () => {
  it('maps every route family to its scope and allowed workloads', () => {
    expect(ROUTE_CONTRACTS).toEqual({
      routingTablesRead: {
        scope: 'auto-routing-benchmark:routing-tables.read',
        workloads: ['ai-gateway', 'auto-routing', 'web'],
      },
      adminRead: {
        scope: 'auto-routing-benchmark:admin.read',
        workloads: ['web'],
      },
      adminWrite: {
        scope: 'auto-routing-benchmark:admin.write',
        workloads: ['web'],
      },
      caseAdmit: {
        scope: 'auto-routing-benchmark:case-inference',
        workloads: ['ai-gateway'],
      },
      clientEval: {
        scope: 'auto-routing-benchmark:client-eval.execute',
        workloads: ['auto-routing'],
      },
    });
  });
});

describe('routeFamily', () => {
  it('matches one segment per parameter and HEAD as GET', () => {
    expect(routeFamily('GET', '/admin/runs/abc/summaries')).toBe('adminRead');
    expect(routeFamily('HEAD', '/admin/runs/abc/summaries')).toBe('adminRead');
    expect(routeFamily('POST', '/admin/runs/abc/cancel')).toBe('adminWrite');
    expect(routeFamily('GET', '/admin/runs//summaries')).toBeNull();
    expect(routeFamily('GET', '/admin/runs/a/b/summaries')).toBeNull();
    expect(routeFamily('DELETE', '/admin/config')).toBeNull();
  });
});

describe('the admin routes', () => {
  it.each(ADMIN_FAMILIES)('admits an STS token on %s and logs the sts admission', async family => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), family, env, bearer(await token(family)));
    expect(response.status).toBe(200);
    expect(secretReads()).toBe(0);
    // The one receiver keeps its verifier per isolate, so an earlier test may have warmed it.
    expect(fetches.filter(url => url !== JWKS_URL)).toEqual([]);
    const [line] = counterLines();
    expect(Object.keys(line ?? {}).sort()).toEqual(
      ['auth', 'caller', 'count', 'event', 'minute', 'receiver', 'route', 'v'].sort()
    );
    expect(line).toMatchObject({
      event: 'kilo_internal_auth',
      receiver: 'auto-routing-benchmark',
      route: COUNTER_ROUTE,
      auth: 'sts',
      caller: FAMILY_WORKLOAD[family],
      count: 1,
    });
  });

  it.each(ADMIN_FAMILIES)('refuses the shared secret on %s without reading it', async family => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), family, env, bearer(LEGACY_SECRET));
    expect(response.status).toBe(401);
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
  });

  it.each(['ai-gateway', 'web'])('admits %s on the routing tables', async workload => {
    const { env } = makeEnv(PRODUCTION);
    const response = await call(
      testApp(),
      'routingTablesRead',
      env,
      bearer(await token('routingTablesRead', {}, workload))
    );
    expect(response.status).toBe(200);
  });

  it('refuses a malformed token without reading the secret', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'adminRead', env, bearer('aaaa.bbbb.cccc'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    expect(secretReads()).toBe(0);
  });

  it('serves static protected-resource metadata and never the shared secret', async () => {
    const secret = 'shared-secret-that-must-not-be-published';
    const { env, secretReads } = makeEnv(PRODUCTION, secret);
    const response = await workerApp.request(
      'https://auto-routing-benchmark.kiloapps.io/.well-known/oauth-protected-resource',
      {},
      env
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const metadata = JSON.parse(text);
    expect(metadata).toEqual({
      resource: 'https://auto-routing-benchmark.kiloapps.io',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: Object.values(ROUTE_CONTRACTS).map(contract => contract.scope),
    });
    expect(metadata.resource).toBe(AUTO_ROUTING_BENCHMARK_PRODUCTION_ORIGIN);
    expect(text).not.toContain(secret);
    expect(secretReads()).toBe(0);
  });

  it('answers 404 on a path outside the table without reading the secret', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(
      testApp(),
      { method: 'DELETE', path: '/admin/config' },
      env,
      bearer(await token('adminWrite'))
    );
    expect(response.status).toBe(404);
    expect(secretReads()).toBe(0);
    expect(fetches).toEqual([]);
  });

  it('answers 404 on an unregistered /admin path before the router-query validator', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const unmatched = await workerApp.request(
      'https://auto-routing-benchmark.kiloapps.io/admin/nonexistent?router=invalid',
      {},
      env
    );
    expect(unmatched.status).toBe(404);
    expect(secretReads()).toBe(0);
    expect(fetches).toEqual([]);

    // A registered admin route still validates the query before its handler runs.
    const registered = await call(
      workerApp,
      { method: 'GET', path: '/admin/config?router=invalid' },
      env,
      bearer(await token('adminRead'))
    );
    expect(registered.status).toBe(400);
    await expect(registered.json()).resolves.toEqual({ error: 'Invalid router' });
  });

  it('serves /health and answers 404 on an unmatched path without reading the secret', async () => {
    const { env, secretReads } = makeEnv();
    const health = await workerApp.request(
      'https://auto-routing-benchmark.kiloapps.io/health',
      {},
      env
    );
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({
      status: 'ok',
      service: 'auto-routing-benchmark',
    });
    const unmatched = await workerApp.request(
      'https://auto-routing-benchmark.kiloapps.io/no-such-path',
      {},
      env
    );
    expect(unmatched.status).toBe(404);
    expect(secretReads()).toBe(0);
  });

  it('answers 500 for an STS token while STS_ENVIRONMENT is unset', async () => {
    const { env } = makeEnv();
    const response = await call(testApp(), 'adminWrite', env, bearer(await token('adminWrite')));
    expect(response.status).toBe(500);
  });
});

describe('STS token checks', () => {
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, () => Promise<string>, number][] = [
    ['a wrong audience', () => token('adminWrite', { aud: 'auto-routing' }), 403],
    ['the scope of another route', () => token('adminRead'), 403],
    ['an expired token', () => token('adminWrite', { iat: now - 900, exp: now - 600 }), 401],
    ['a wrong issuer', () => token('adminWrite', { iss: 'https://sts.example.test' }), 401],
    ['another environment', () => token('adminWrite', { env: 'development' }), 401],
    ['a workload outside the route', () => token('adminWrite', {}, 'ai-gateway'), 403],
  ];

  it.each(cases)('refuses %s on an admin write', async (_name, make, status) => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'adminWrite', env, bearer(await make()));
    expect(response.status).toBe(status);
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
    // The refusal line alone names the route and the rule.
    const refusal = logs.find(line => line.includes('"internal_receiver_sts_refused"'));
    expect(JSON.parse(refusal ?? '{}')).toMatchObject({
      receiver: 'auto-routing-benchmark',
      route: 'admin_and_client',
      status,
    });
  });

  it('requires exactly the scopes STS_SCOPE_REGISTRY lists for this audience', () => {
    expect(STS_SCOPE_REGISTRY[AUTO_ROUTING_BENCHMARK_STS_AUDIENCE]?.scopes).toEqual(
      Object.values(ROUTE_CONTRACTS).map(contract => contract.scope)
    );
  });

  it.each(['web', 'ai-gateway', 'auto-routing'])(
    'refuses a routing-tables.read token from %s on the paid request routing table',
    async workload => {
      const paidTable = { method: 'POST', path: PAID_BENCHMARK_ADMIN_ROUTING_TABLE_PATH };
      expect(routeFamily(paidTable.method, paidTable.path)).toBe('adminRead');
      const { env } = makeEnv(PRODUCTION);
      const sts = await token('routingTablesRead', {}, workload);
      const response = await call(testApp(), paidTable, env, bearer(sts));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: 'insufficient_scope',
        scope: ROUTE_CONTRACTS.adminRead.scope,
      });
      expect(counterLines()).toEqual([]);
      // The route itself admits its own scope from web.
      const admitted = await call(testApp(), paidTable, env, bearer(await token('adminRead')));
      expect(admitted.status).toBe(200);
    }
  );
});

describe('route table', () => {
  it('lists each governed route once and classifies it by its manifest family', () => {
    const routes = GOVERNED_ROUTES.map(route => `${route.method} ${route.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    for (const route of GOVERNED_ROUTES) {
      expect(routeFamily(route.method, route.path)).toBe(route.family);
    }
  });

  it('keeps every governed route at its contracted method, path and family', () => {
    const key = (route: { method: string; path: string }) => `${route.method} ${route.path}`;
    expect([...GOVERNED_ROUTES].sort((a, b) => key(a).localeCompare(key(b)))).toEqual(
      [
        { method: 'GET', path: '/admin/classifier-winner', family: 'routingTablesRead' },
        { method: 'GET', path: '/admin/config', family: 'adminRead' },
        { method: 'GET', path: '/admin/paid-requests', family: 'adminRead' },
        { method: 'GET', path: '/admin/paid-requests/progress', family: 'adminRead' },
        { method: 'GET', path: '/admin/platform-measurements', family: 'adminRead' },
        { method: 'GET', path: '/admin/registry', family: 'adminRead' },
        { method: 'GET', path: '/admin/routing-table', family: 'routingTablesRead' },
        { method: 'GET', path: '/admin/runs', family: 'adminRead' },
        { method: 'GET', path: '/admin/runs/:runId/summaries', family: 'adminRead' },
        { method: 'GET', path: '/admin/scheduler-config', family: 'adminRead' },
        { method: 'POST', path: '/admin/alias-promotion', family: 'adminWrite' },
        { method: 'POST', path: '/admin/custom-router-benchmark', family: 'adminWrite' },
        { method: 'POST', path: '/admin/custom-router-blocked-models', family: 'adminRead' },
        { method: 'POST', path: '/admin/custom-router-epoch', family: 'routingTablesRead' },
        { method: 'POST', path: '/admin/custom-router-status', family: 'adminRead' },
        { method: 'POST', path: '/admin/custom-router-status-batch', family: 'adminRead' },
        { method: 'POST', path: '/admin/custom-router-table', family: 'routingTablesRead' },
        { method: 'POST', path: '/admin/custom-router-table-version', family: 'routingTablesRead' },
        { method: 'POST', path: '/admin/debug-cli', family: 'adminWrite' },
        { method: 'POST', path: '/admin/paid-requests/pause', family: 'adminWrite' },
        { method: 'POST', path: '/admin/paid-requests/routing-table', family: 'adminRead' },
        { method: 'POST', path: '/admin/profiles/register', family: 'adminWrite' },
        { method: 'POST', path: '/admin/profiles/subscriptions', family: 'adminWrite' },
        { method: 'POST', path: '/admin/registry/readmit', family: 'adminWrite' },
        { method: 'POST', path: '/admin/registry/refresh', family: 'adminWrite' },
        {
          method: 'POST',
          path: '/admin/registry/remeasure-prompt-transport',
          family: 'adminWrite',
        },
        { method: 'POST', path: '/admin/registry/requeue', family: 'adminWrite' },
        { method: 'POST', path: '/admin/registry/requeue-immediate', family: 'adminWrite' },
        { method: 'POST', path: '/admin/runs', family: 'adminWrite' },
        { method: 'POST', path: '/admin/runs/:runId/cancel', family: 'adminWrite' },
        { method: 'POST', path: '/internal/case-admit', family: 'caseAdmit' },
        { method: 'POST', path: '/v1/eval/case', family: 'clientEval' },
        { method: 'POST', path: '/v1/eval/plan', family: 'clientEval' },
        { method: 'POST', path: '/v1/eval/result', family: 'clientEval' },
        { method: 'PUT', path: '/admin/config', family: 'adminWrite' },
        { method: 'PUT', path: '/admin/scheduler-config', family: 'adminWrite' },
      ].sort((a, b) => key(a).localeCompare(key(b)))
    );
  });

  it('names every registered STS route, and nothing else', () => {
    // Hono lists one entry per handler, so a route with a validator appears twice.
    const registered = [
      ...new Set(
        workerApp.routes
          .filter(
            r =>
              r.method !== 'ALL' &&
              (r.path.startsWith('/admin/') ||
                r.path === BENCHMARK_CASE_ADMIT_PATH ||
                CLIENT_EVAL_PATHS.includes(r.path))
          )
          .map(r => `${r.method} ${r.path}`)
      ),
    ].sort();
    expect(GOVERNED_ROUTES.map(r => `${r.method} ${r.path}`).sort()).toEqual(registered);
  });

  it('governs the benchmark admin read routes at their exact paths', () => {
    expect(GOVERNED_ROUTES).toEqual(
      expect.arrayContaining([
        { method: 'GET', path: '/admin/routing-table', family: 'routingTablesRead' },
        { method: 'GET', path: '/admin/classifier-winner', family: 'routingTablesRead' },
      ])
    );
  });

  it('expands parameterized run paths with percent-encoded ids', () => {
    expect(benchmarkAdminRunSummariesPath('decider/1')).toBe('/admin/runs/decider%2F1/summaries');
    expect(benchmarkAdminRunCancelPath('run id')).toBe('/admin/runs/run%20id/cancel');
  });

  it('registers admin routes from the canonical manifest', async () => {
    const actual = await vi.importActual<typeof AuthModule>('./auth');
    const manifest = {
      ...actual.GOVERNED_ROUTE_TABLE,
      runSummariesGet: {
        ...actual.GOVERNED_ROUTE_TABLE.runSummariesGet,
        path: '/admin/runs/:runId/manifest-summaries',
      },
    };
    vi.doMock('./auth', () => ({
      ...actual,
      GOVERNED_ROUTE_TABLE: manifest,
      GOVERNED_ROUTES: Object.values(manifest),
    }));
    try {
      vi.resetModules();
      const [{ GOVERNED_ROUTES: routes }, { registerAdminRoutes }] = await Promise.all([
        import('./auth'),
        import('./admin'),
      ]);

      expect(routes).toContainEqual({
        method: 'GET',
        path: '/admin/runs/:runId/manifest-summaries',
        family: 'adminRead',
      });

      const app = new Hono<HonoEnv>();
      registerAdminRoutes(app);
      const registered = app.routes.map(route => `${route.method} ${route.path}`);
      expect(registered).toContain('GET /admin/runs/:runId/manifest-summaries');
      expect(registered).not.toContain('GET /admin/runs/:runId/summaries');
    } finally {
      vi.doUnmock('./auth');
      vi.resetModules();
    }
  });

  it('registers and governs the admin reads at the shared contract paths', async () => {
    const actual = await vi.importActual<typeof AutoRoutingContracts>(
      '@kilocode/auto-routing-contracts'
    );
    vi.doMock('@kilocode/auto-routing-contracts', () => ({
      ...actual,
      BENCHMARK_ROUTING_TABLE_PATH: '/admin/shared-routing-table',
      BENCHMARK_CLASSIFIER_WINNER_PATH: '/admin/shared-classifier-winner',
    }));
    try {
      vi.resetModules();
      const [{ GOVERNED_ROUTES: routes, routeFamily: family }, { registerAdminRoutes }] =
        await Promise.all([import('./auth'), import('./admin')]);

      expect(routes).toEqual(
        expect.arrayContaining([
          { method: 'GET', path: '/admin/shared-routing-table', family: 'routingTablesRead' },
          { method: 'GET', path: '/admin/shared-classifier-winner', family: 'routingTablesRead' },
        ])
      );
      expect(family('GET', '/admin/shared-routing-table')).toBe('routingTablesRead');
      expect(family('GET', '/admin/shared-classifier-winner')).toBe('routingTablesRead');

      const app = new Hono<HonoEnv>();
      registerAdminRoutes(app);
      expect(app.routes.map(route => `${route.method} ${route.path}`)).toEqual(
        expect.arrayContaining([
          'GET /admin/shared-routing-table',
          'GET /admin/shared-classifier-winner',
        ])
      );
    } finally {
      vi.doUnmock('@kilocode/auto-routing-contracts');
      vi.resetModules();
    }
  });
});

describe('logs', () => {
  it('never carry a token or the shared secret', async () => {
    const tokens: string[] = [];
    const { env } = makeEnv(PRODUCTION);
    for (const family of ADMIN_FAMILIES) {
      const good = await token(family);
      const bad = await token(family, { aud: 'o11y' });
      tokens.push(good, bad);
      for (const value of [LEGACY_SECRET, good, bad, 'wrong']) {
        await call(testApp(), family, env, bearer(value));
      }
    }
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(LEGACY_SECRET);
      for (const value of tokens) expect(line).not.toContain(value.split('.')[2]);
    }
  });
});
