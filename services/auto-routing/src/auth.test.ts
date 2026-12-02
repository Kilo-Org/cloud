import { STS_ISSUERS, STS_SCOPE_REGISTRY } from '@kilocode/sts-contracts';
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
import { SECRETS_COMPARE_EVENT, secretsComparison } from './secrets-compare';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from './test-support/sts-token-fixture';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LEGACY_SECRET = 'legacy-internal-value';
const PRODUCTION = { STS_ENVIRONMENT: 'production' };

const FAMILY_ROUTE: Record<RouteFamily, { method: string; path: string }> = {
  adminRead: { method: 'GET', path: '/admin/classifier-model' },
  adminWrite: { method: 'PUT', path: '/admin/routing-mode' },
  decide: { method: 'POST', path: '/decide' },
};
const FAMILY_WORKLOAD: Record<RouteFamily, string> = {
  adminRead: 'web',
  adminWrite: 'web',
  decide: 'ai-gateway',
};
/** Main's item-9 route labels, unchanged. */
const FAMILY_COUNTER_ROUTE: Record<RouteFamily, string> = {
  adminRead: 'admin',
  adminWrite: 'admin',
  decide: 'decide',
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

/** An env whose legacy secret read is counted, plus the switch settings under test. */
function makeEnv(
  vars: Record<string, string | undefined> = {},
  secret = LEGACY_SECRET,
  readFailure?: Error
) {
  let secretReads = 0;
  const env = {
    INTERNAL_API_SECRET_PROD: {
      async get() {
        secretReads += 1;
        if (readFailure !== undefined) throw readFailure;
        return secret;
      },
    },
    ...vars,
  } as unknown as Env;
  return { env, secretReads: () => secretReads };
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
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  };
  const response = await hono.request(
    `https://auto-routing.kiloapps.io${route.path}`,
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
    expect(JSON.parse(text)).toEqual({
      resource: 'https://auto-routing.kiloapps.io',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [
        'auto-routing:admin.read',
        'auto-routing:admin.write',
        'auto-routing:decide',
      ],
    });
    expect(text).not.toContain(LEGACY_SECRET);
  });

  it('answers 500 for an STS token while STS_ENVIRONMENT is unset', async () => {
    const { env } = makeEnv();
    const response = await call(testApp(), 'decide', env, bearer(await token('decide')));
    expect(response.status).toBe(500);
  });

  it('keeps the shared secret on /health', async () => {
    const { env } = makeEnv(PRODUCTION);
    expect(
      (
        await call(testApp(), { method: 'GET', path: '/health' }, env, bearer(LEGACY_SECRET))
      ).status
    ).toBe(200);
    expect((await call(testApp(), { method: 'GET', path: '/health' }, env)).status).toBe(401);
  });
});

describe('STS token checks', () => {
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, () => Promise<string>, number][] = [
    ['a wrong audience', () => token('decide', { aud: 'o11y' }), 403],
    ['the scope of another route', () => token('adminRead', {}, 'ai-gateway'), 403],
    ['an expired token', () => token('decide', { iat: now - 900, exp: now - 600 }), 401],
    ['a wrong issuer', () => token('decide', { iss: STS_ISSUERS.staging }), 401],
    ['another environment', () => token('decide', { env: 'staging' }), 401],
    ['a workload outside the route', () => token('decide', {}, 'web'), 403],
  ];

  it.each(cases)('refuses %s on decide', async (_name, make, status) => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const response = await call(testApp(), 'decide', env, bearer(await make()));
    expect(response.status).toBe(status);
    expect(secretReads()).toBe(0);
    expect(counterLines()).toEqual([]);
    // The refusal line alone names the route family and its scope.
    const refusal = logs.find(line => line.includes('"auto_routing_sts_refused"'));
    expect(JSON.parse(refusal ?? '{}')).toMatchObject({
      family: 'decide',
      scope: 'auto-routing:decide',
      status,
    });
  });

  it('requires exactly the scopes STS_SCOPE_REGISTRY lists for this audience', () => {
    expect(STS_SCOPE_REGISTRY[AUTO_ROUTING_STS_AUDIENCE]?.scopes).toEqual(
      Object.values(ROUTE_CONTRACTS).map(contract => contract.scope)
    );
  });
});

describe('unregistered paths', () => {
  it('are refused without reaching a handler, whatever the credential', async () => {
    const { env, secretReads } = makeEnv(PRODUCTION);
    const hono = testApp();
    for (const route of [
      { method: 'GET', path: '/admin/unregistered' },
      { method: 'GET', path: '/decide' },
    ]) {
      expect((await call(hono, route, env)).status).toBe(401);
      expect((await call(hono, route, env, bearer(LEGACY_SECRET))).status).toBe(401);
      expect(
        (await call(hono, route, env, bearer(await token('decide')))).status
      ).toBe(401);
    }
    expect(secretReads()).toBe(0);
  });
});

describe('secrets comparison hook', () => {
  it('skips refused requests and /health, even with a valid shared secret there', async () => {
    const admitted = vi.spyOn(secretsComparison, 'admitted').mockImplementation(() => {});
    const { env } = makeEnv({ ...PRODUCTION, SECRETS_COMPARE_ENABLED: 'true' });
    const hono = testApp();
    const health = { method: 'GET', path: '/health' };
    expect((await call(hono, health, env)).status).toBe(401);
    expect((await call(hono, health, env, bearer(LEGACY_SECRET))).status).toBe(200);
    expect((await call(hono, 'decide', env, bearer('wrong'))).status).toBe(401);
    expect(admitted).not.toHaveBeenCalled();
  });

  it('skips unregistered routes and samples an admitted governed request', async () => {
    const admitted = vi.spyOn(secretsComparison, 'admitted').mockImplementation(() => {});
    const { env } = makeEnv({ ...PRODUCTION, SECRETS_COMPARE_ENABLED: 'true' });
    const hono = testApp();
    expect(
      (await call(hono, { method: 'GET', path: '/admin/unregistered' }, env, bearer(LEGACY_SECRET)))
        .status
    ).toBe(401);
    expect(admitted).not.toHaveBeenCalled();

    expect((await call(hono, 'decide', env, bearer(await token('decide')))).status).toBe(200);
    expect(admitted).toHaveBeenCalledExactlyOnceWith(env, expect.any(Function));
  });

  it('samples only accepted STS tokens', async () => {
    const admitted = vi.spyOn(secretsComparison, 'admitted').mockImplementation(() => {});
    const { env } = makeEnv({ ...PRODUCTION, SECRETS_COMPARE_ENABLED: 'true' });
    const hono = testApp();
    const refused = await call(hono, 'decide', env, bearer(await token('decide', {}, 'web')));
    expect(refused.status).toBe(403);
    expect(admitted).not.toHaveBeenCalled();

    const response = await call(hono, 'decide', env, bearer(await token('decide')));
    expect(response.status).toBe(200);
    expect(admitted).toHaveBeenCalledExactlyOnceWith(env, expect.any(Function));
  });

  it('keeps the response independent of a pending comparison', async () => {
    const held = Promise.withResolvers<string>();
    const env = {
      ...makeEnv({ ...PRODUCTION, SECRETS_COMPARE_ENABLED: 'true' }).env,
      OPENROUTER_API_KEY: { get: () => held.promise },
      STS: {
        getBundle: async () => ({
          status: 'ok',
          workload: 'auto-routing',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-11-28T00:00:00.000Z',
          secrets: { OPENROUTER_API_KEY: { value: 'fixture-key', version: 1 } },
          missing: ['O11Y_CF_AE_API_TOKEN', 'AUTO_ROUTING_DECISION_SECRET'],
        }),
      },
    };
    const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
    const response = await testApp().request(
      'https://auto-routing.kiloapps.io/decide',
      { method: 'POST', headers: bearer(await token('decide')) },
      env,
      { waitUntil, passThroughOnException() {}, props: {} }
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    expect(waitUntil).toHaveBeenCalled();
    expect(logs.some(line => line.startsWith(SECRETS_COMPARE_EVENT))).toBe(false);

    held.resolve('fixture-key');
    await Promise.all(waitUntil.mock.calls.map(([work]) => work));
    expect(logs.filter(line => line.startsWith(SECRETS_COMPARE_EVENT))).toHaveLength(3);
  });
});

describe('route table', () => {
  it('names every registered /admin and /decide route of the worker, and nothing else', () => {
    // Hono lists one entry per handler, so a route with a validator appears twice.
    const registered = [
      ...new Set(
        workerApp.routes
          .filter(r => r.method !== 'ALL' && (r.path.startsWith('/admin/') || r.path === '/decide'))
          .map(r => `${r.method} ${r.path}`)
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
