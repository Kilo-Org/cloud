import {
  AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH,
  AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH,
  AUTO_ROUTING_CLASSIFY_PATH,
  AUTO_ROUTING_DECIDE_PATH,
  AUTO_ROUTING_PREVIEW_PATH,
  AUTO_ROUTING_PRODUCTION_ORIGIN,
  CUSTOM_ROUTER_DECIDE_PATH,
  CUSTOM_ROUTER_EVAL_CASE_PATH,
  CUSTOM_ROUTER_EVAL_PLAN_PATH,
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
} from '@kilocode/auto-routing-contracts';
import { STS_ISSUERS, STS_SCOPE_REGISTRY, STS_SCOPE_WORKLOADS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_ROUTING_STS_AUDIENCE,
  GOVERNED_ROUTES,
  ROUTE_CONTRACTS,
  createAuthMiddleware,
  type RouteFamily,
} from './auth';
import type { HonoEnv } from './hono-env';
import { app as workerApp } from './index';
import type * as ModelClassifierModule from './model-classifier';
import { stsBinding } from './test-support/sts-bundle';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
vi.mock('./model-classifier', async importOriginal => {
  const actual = await importOriginal<typeof ModelClassifierModule>();
  classifyNormalizedInput.mockImplementation(actual.classifyNormalizedInput);
  return { ...actual, classifyNormalizedInput };
});

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LEGACY_SECRET = 'legacy-internal-value';
const PRODUCTION = { STS_ENVIRONMENT: 'production' };

const FAMILY_ROUTE: Record<RouteFamily, { method: string; path: string }> = {
  adminRead: { method: 'GET', path: AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH },
  adminWrite: { method: 'PUT', path: AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH },
  decide: { method: 'POST', path: AUTO_ROUTING_DECIDE_PATH },
  classify: { method: 'POST', path: AUTO_ROUTING_CLASSIFY_PATH },
};
const FAMILY_WORKLOAD: Record<RouteFamily, string> = {
  adminRead: 'web',
  adminWrite: 'web',
  decide: 'ai-gateway',
  classify: 'ai-gateway',
};
/** Main's item-9 route labels, unchanged, plus the classify family's own label. */
const FAMILY_COUNTER_ROUTE: Record<RouteFamily, string> = {
  adminRead: 'admin',
  adminWrite: 'admin',
  decide: 'decide',
  classify: 'classify',
};
const FAMILIES = Object.keys(FAMILY_ROUTE) as RouteFamily[];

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

/** Every governed route behind a fresh guard, so no key set carries over between tests. */
function testApp() {
  const hono = new Hono<HonoEnv>();
  hono.use('*', createAuthMiddleware());
  for (const route of GOVERNED_ROUTES) {
    hono.on(route.method, route.path, c => c.json({ ok: true }));
  }
  hono.get('/health', c => c.json({ ok: true }));
  return hono;
}

async function call(
  hono: Hono<HonoEnv>,
  family: RouteFamily | { method: string; path: string },
  env: Env,
  headers: HeadersInit = {}
) {
  const route = typeof family === 'string' ? FAMILY_ROUTE[family] : family;
  const response = await hono.request(
    `https://auto-routing.kiloapps.io${route.path}`,
    { method: route.method, headers },
    env,
    {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
    }
  );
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
      audience: AUTO_ROUTING_STS_AUDIENCE,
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

describe('the internal routes', () => {
  it.each(FAMILIES)('admits an STS token on %s and logs the sts admission', async family => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), family, env, bearer(await token(family)));
    expect(response.status).toBe(200);
    expect(secretReads()).toBe(0);
    expect(fetches).toEqual([JWKS_URL]);
    const [line] = counterLines();
    expect(Object.keys(line ?? {}).sort()).toEqual(
      ['auth', 'caller', 'count', 'event', 'minute', 'receiver', 'route', 'v'].sort()
    );
    expect(line).toMatchObject({
      event: 'kilo_internal_auth',
      receiver: 'auto-routing',
      route: FAMILY_COUNTER_ROUTE[family],
      auth: 'sts',
      caller: FAMILY_WORKLOAD[family],
      count: 1,
    });
  });

  it.each(FAMILIES)('refuses the shared secret on %s without reading it', async family => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), family, env, bearer(LEGACY_SECRET));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
  });

  it('challenges a request without a credential', async () => {
    const { env } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'decide', env);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://auto-routing.kiloapps.io/.well-known/oauth-protected-resource"'
    );
  });

  it('refuses a malformed token without reading the secret', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'decide', env, bearer('aaaa.bbbb.cccc'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    expect(secretReads()).toBe(0);
  });

  it('serves the protected-resource metadata on the real app', async () => {
    const { env } = makeEnv(PRODUCTION);
    const response = await workerApp.request(
      'https://auto-routing.kiloapps.io/.well-known/oauth-protected-resource',
      {},
      env
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const metadata = JSON.parse(text);
    expect(metadata).toEqual({
      resource: 'https://auto-routing.kiloapps.io',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        'auto-routing:admin.read',
        'auto-routing:admin.write',
        'auto-routing:decide',
        'auto-routing:classify',
      ],
    });
    expect(metadata.resource).toBe(AUTO_ROUTING_PRODUCTION_ORIGIN);
    expect(text).not.toContain(LEGACY_SECRET);
  });

  it('keeps the real classify route disabled after gateway classify admission', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const configGet = vi.fn(async () => '1');
    const response = await workerApp.request(
      'https://auto-routing.kiloapps.io/classify',
      {
        method: 'POST',
        headers: { ...bearer(await token('classify')), 'content-type': 'application/json' },
        body: JSON.stringify({
          input: {
            apiKind: 'chat_completions',
            requestedModel: 'synthetic/manual-model',
            systemPromptPrefix: null,
            userPromptPrefix: 'Synthetic request',
            messageCount: 1,
            hasTools: false,
            stream: false,
            providerHints: { provider: null, providerOptions: null },
          },
          userId: 'synthetic-user',
          sessionId: null,
          machineId: null,
          clientRequestId: null,
          mode: null,
          userAgent: null,
          bodyBytes: 0,
        }),
      },
      { ...env, AUTO_ROUTING_CONFIG: { get: configGet } } as unknown as Env
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sampled: false, classification: null });
    expect(configGet).not.toHaveBeenCalled();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
    expect(secretReads()).toBe(0);
    expect(fetches.every(url => url === JWKS_URL)).toBe(true);
  });

  it('answers 500 for an STS token while STS_ENVIRONMENT is unset', async () => {
    const { env } = makeEnv();
    const response = await call(testApp(), 'decide', env, bearer(await token('decide')));
    expect(response.status).toBe(500);
  });

  it('serves /health as public static liveness without reading the secret', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const health = { method: 'GET', path: '/health' };
    expect((await call(testApp(), health, env)).status).toBe(200);
    expect((await call(testApp(), health, env, bearer(LEGACY_SECRET))).status).toBe(200);
    expect(secretReads()).toBe(0);
  });
});

describe('the classify route', () => {
  it('rejects decide-only access to classify', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const handler = vi.fn(() => new Response(null, { status: 204 }));
    const hono = new Hono<HonoEnv>();
    hono.use('*', createAuthMiddleware());
    hono.post(AUTO_ROUTING_CLASSIFY_PATH, handler);
    const decideOnly = await signToken(
      signer,
      serviceClaims({
        issuer: ISSUER,
        workload: 'ai-gateway',
        audience: AUTO_ROUTING_STS_AUDIENCE,
        scope: 'auto-routing:decide',
      })
    );

    const response = await call(
      hono,
      { method: 'POST', path: AUTO_ROUTING_CLASSIFY_PATH },
      env,
      bearer(decideOnly)
    );

    expect(response.status).toBe(403);
    expect(handler).toHaveBeenCalledTimes(0);
    expect(secretReads()).toBe(0);
  });

  it('treats the legacy x-internal-api-key header on classify as no credential', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const handler = vi.fn(() => new Response(null, { status: 204 }));
    const hono = new Hono<HonoEnv>();
    hono.use('*', createAuthMiddleware());
    hono.post(AUTO_ROUTING_CLASSIFY_PATH, handler);
    const route = { method: 'POST', path: AUTO_ROUTING_CLASSIFY_PATH };
    const legacy = { 'x-internal-api-key': LEGACY_SECRET };

    const headerOnly = await call(hono, route, env, legacy);
    expect(headerOnly.status).toBe(401);

    const mixed = await call(hono, route, env, {
      ...legacy,
      ...bearer(await token('classify')),
    });
    expect(mixed.status).toBe(400);
    expect(mixed.headers.get('www-authenticate')).toContain('invalid_request');

    expect(handler).toHaveBeenCalledTimes(0);
    expect(secretReads()).toBe(0);
  });

  it('admits only the gateway classify credential', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const hono = testApp();

    expect((await call(hono, 'classify', env, bearer(await token('classify')))).status).toBe(200);
    expect(
      (await call(hono, 'classify', env, bearer(await token('classify', {}, 'web')))).status
    ).toBe(403);
    expect((await call(hono, 'classify', env, bearer(await token('adminWrite')))).status).toBe(403);
    expect((await call(hono, 'classify', env, bearer(LEGACY_SECRET))).status).toBe(401);
    expect((await call(hono, 'classify', env)).status).toBe(401);
    expect(secretReads()).toBe(0);
  });

  it.each([AUTO_ROUTING_DECIDE_PATH, AUTO_ROUTING_PREVIEW_PATH])(
    'keeps %s on the decide credential only',
    async path => {
      const { env } = makeEnv(PRODUCTION);
      const hono = testApp();
      const route = { method: 'POST', path };

      expect((await call(hono, route, env, bearer(await token('decide')))).status).toBe(200);
      expect((await call(hono, route, env, bearer(await token('classify')))).status).toBe(403);
    }
  );
});

describe('STS token checks', () => {
  it('limits /preview to the gateway decide credential', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const hono = testApp();
    const preview = { method: 'POST', path: AUTO_ROUTING_PREVIEW_PATH };

    expect((await call(hono, preview, env, bearer(await token('decide')))).status).toBe(200);
    expect((await call(hono, preview, env, bearer(await token('adminRead')))).status).toBe(403);
    expect((await call(hono, preview, env, bearer(await token('classify')))).status).toBe(403);
    expect((await call(hono, preview, env, bearer(await token('decide', {}, 'web')))).status).toBe(
      403
    );
    expect((await call(hono, preview, env, bearer(LEGACY_SECRET))).status).toBe(401);
    expect((await call(hono, preview, env)).status).toBe(401);
    expect(secretReads()).toBe(0);
  });

  const now = Math.floor(Date.now() / 1000);
  const cases: [string, () => Promise<string>, number][] = [
    ['a wrong audience', () => token('decide', { aud: 'o11y' }), 403],
    ['the scope of another route', () => token('adminRead', {}, 'ai-gateway'), 403],
    ['an expired token', () => token('decide', { iat: now - 900, exp: now - 600 }), 401],
    ['a wrong issuer', () => token('decide', { iss: 'https://sts.example.test' }), 401],
    ['another environment', () => token('decide', { env: 'development' }), 401],
    ['a workload outside the route', () => token('decide', {}, 'web'), 403],
  ];

  it.each(cases)('refuses %s on decide', async (_name, make, status) => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'decide', env, bearer(await make()));
    expect(response.status).toBe(status);
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
    // The refusal line alone names the route and the rule.
    const refusal = logs.find(line => line.includes('"internal_receiver_sts_refused"'));
    expect(JSON.parse(refusal ?? '{}')).toMatchObject({
      receiver: 'auto-routing',
      route: 'decide',
      status,
    });
  });

  it('requires exactly the scopes STS_SCOPE_REGISTRY lists for this audience', () => {
    expect(STS_SCOPE_REGISTRY[AUTO_ROUTING_STS_AUDIENCE]?.scopes).toEqual(
      Object.values(ROUTE_CONTRACTS).map(contract => contract.scope)
    );
  });

  it('derives every route family workload allowlist from STS_SCOPE_WORKLOADS', () => {
    for (const family of FAMILIES) {
      const contract = ROUTE_CONTRACTS[family];
      expect(contract.workloads).toBe(
        STS_SCOPE_WORKLOADS[contract.scope as keyof typeof STS_SCOPE_WORKLOADS]
      );
    }
  });
});

describe('unregistered paths', () => {
  it('answer 404 without reaching a handler or reading the secret, whatever the credential', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const hono = testApp();
    for (const route of [
      { method: 'GET', path: '/admin/unregistered' },
      { method: 'GET', path: AUTO_ROUTING_DECIDE_PATH },
    ]) {
      expect((await call(hono, route, env)).status).toBe(404);
      expect((await call(hono, route, env, bearer(LEGACY_SECRET))).status).toBe(404);
      expect((await call(hono, route, env, bearer(await token('decide')))).status).toBe(404);
    }
    expect(secretReads()).toBe(0);
    expect(fetches).toEqual([]);
  });
});

describe('route table', () => {
  it('names every registered internal route, and nothing else', () => {
    const publicRoutes = new Set([
      'GET /health',
      `POST ${CUSTOM_ROUTER_DECIDE_PATH}`,
      `POST ${CUSTOM_ROUTER_EVAL_PLAN_PATH}`,
      `POST ${CUSTOM_ROUTER_EVAL_CASE_PATH}`,
      `POST ${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
    ]);
    // Hono lists one entry per handler, so a route with a validator appears twice.
    const registered = [
      ...new Set(
        workerApp.routes
          .filter(r => r.method !== 'ALL')
          .map(r => `${r.method} ${r.path}`)
          .filter(route => !publicRoutes.has(route))
      ),
    ].sort();
    expect(GOVERNED_ROUTES.map(r => `${r.method} ${r.path}`).sort()).toEqual(registered);
  });
});

describe('logs', () => {
  it('never carry a token or the shared secret', async () => {
    const tokens: string[] = [];
    for (const family of FAMILIES) {
      const { env } = makeEnv(PRODUCTION);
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
