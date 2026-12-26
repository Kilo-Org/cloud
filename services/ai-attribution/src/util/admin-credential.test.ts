import { Hono } from 'hono';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import app, { type HonoContext } from '../ai-attribution.worker';
import {
  ADMIN_READ_ROUTE,
  ADMIN_WRITE_ROUTE,
  AI_ATTRIBUTION_STS_AUDIENCE,
  adminRouteFor,
  registerAdminRoute,
} from './admin-credential';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { stsBinding } from '../test-support/sts';

jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });
jest.mock('cloudflare:durable-objects', () => ({ retryable: jest.fn() }), { virtual: true });
jest.mock('../../drizzle/migrations', () => ({
  default: { journal: { entries: [] }, migrations: {} },
}));

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LEGACY_SECRET = 'local-test-admin-secret-value';
const ORIGIN = 'https://ai-attribution.kiloapps.io';
const METADATA_PATH = '/.well-known/oauth-protected-resource';
const METADATA_CHALLENGE = `resource_metadata="${ORIGIN}${METADATA_PATH}"`;
const TARGET = '?organization_id=fixture-org&project_id=fixture-project&file_path=index.ts';
const HEALTH = '/admin/health';
const ATTRIBUTIONS = '/admin/attributions';
const READ = '/admin/attribution-events';
const DEBUG = '/admin/debug-data';
const DELETE = '/admin/attribution/42';
const READ_ROUTES = [HEALTH, ATTRIBUTIONS, READ, DEBUG];
const ADMIN_ROUTES = [...READ_ROUTES, DELETE];

const tracker = {
  getAttributionEvents: jest.fn(async () => []),
  getDebugData: jest.fn(async () => ({ summary: { total_attributions: 0 } })),
  getLinesAddedByHash: jest.fn(async () => ({})),
  deleteAttribution: jest.fn(async () => true),
};

let signer: TestSigner;
let fetchMock: jest.SpyInstance;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response(null, { status: 404 });
    });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function env(vars: Record<string, string | undefined> = {}) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ENVIRONMENT: 'production',
    // The production deployment's STS settings: without both, `sts-only` cannot build a verifier
    // and answers 500.
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: ORIGIN,
    ADMIN_SECRET: { get: async () => LEGACY_SECRET },
    STS: stsBinding({ AI_ATTRIBUTION_ADMIN_SECRET: LEGACY_SECRET }),
    ATTRIBUTION_TRACKER: { idFromName: (name: string) => name, get: () => tracker },
    ...vars,
  } as unknown as HonoContext['Bindings'];
}

async function token(
  overrides: Record<string, unknown> = {},
  workload = 'web',
  scope = ADMIN_READ_ROUTE.scope
) {
  return await signToken(signer, {
    ...serviceClaims({
      issuer: ISSUER,
      workload,
      audience: AI_ATTRIBUTION_STS_AUDIENCE,
      scope,
    }),
    ...overrides,
  });
}

async function call(
  envVars: HonoContext['Bindings'],
  path: string,
  headers: Record<string, string> = {},
  method = 'GET'
) {
  // `waitUntil` work is not part of the response; the receiver's keep-alive timer must not
  // delay a test.
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  };
  return app.request(`${ORIGIN}${path}${TARGET}`, { method, headers }, envVars, ctx);
}

describe('environment', () => {
  it('pins production to sts-only: the legacy secret alone is refused', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires STS in development too: the legacy secret alone is refused', async () => {
    const devEnv = env({ ENVIRONMENT: 'development', STS_ENVIRONMENT: 'development' });
    const legacy = await call(devEnv, '/admin/attribution-events', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(legacy.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    const prodBearerOnDev = await call(devEnv, '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
    });
    expect(prodBearerOnDev.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    const unmapped = await call(devEnv, '/admin/unknown', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(unmapped.status).toBe(401);
  });

  function workerAdminRoutes(probe: Hono<HonoContext>) {
    const registered = app.routes.filter(
      route =>
        route.path.startsWith('/admin/') &&
        !route.path.endsWith('/*') &&
        (route.method === 'GET' || route.method === 'POST' || route.method === 'DELETE')
    );
    expect(registered.length).toBeGreaterThan(0);
    for (const route of registered) {
      probe.on(route.method, route.path, c => c.json({}));
    }
    return registered;
  }

  async function resolveRoute(
    configure: (probe: Hono<HonoContext>) => void,
    method: string,
    path: string
  ) {
    const probe = new Hono<HonoContext>();
    let contract: ReturnType<typeof adminRouteFor> = null;
    probe.use('*', async (c, next) => {
      contract = adminRouteFor(c);
      await next();
    });
    configure(probe);
    await probe.request(`${ORIGIN}${path}`, { method });
    return contract;
  }

  async function resolveWorkerRoute(method: string, path: string) {
    return await resolveRoute(workerAdminRoutes, method, path);
  }

  it('stands in front of every admin route the worker serves', async () => {
    for (const path of READ_ROUTES) {
      expect(await resolveWorkerRoute('GET', path)).toBe(ADMIN_READ_ROUTE);
    }
    expect(await resolveWorkerRoute('DELETE', DELETE)).toBe(ADMIN_WRITE_ROUTE);
    expect(await resolveWorkerRoute('POST', '/admin/attributions/track')).toBe(ADMIN_WRITE_ROUTE);
    expect(await resolveWorkerRoute('GET', '/admin/attributions/track')).toBeNull();
    expect(await resolveWorkerRoute('DELETE', READ)).toBeNull();
    expect(await resolveWorkerRoute('GET', DELETE)).toBeNull();
    expect(await resolveWorkerRoute('GET', '/admin/unknown')).toBeNull();
  });

  it('derives a contract for every admin route registered on the worker', async () => {
    const registered = app.routes.filter(
      route =>
        route.path.startsWith('/admin/') &&
        !route.path.endsWith('/*') &&
        (route.method === 'GET' || route.method === 'POST' || route.method === 'DELETE')
    );
    expect(registered.length).toBeGreaterThan(0);
    for (const route of registered) {
      const pathname = route.path.replace(/:[^/]+/g, '42');
      expect({
        path: route.path,
        method: route.method,
        contract: await resolveWorkerRoute(route.method, pathname),
      }).toEqual({
        path: route.path,
        method: route.method,
        contract: route.method === 'GET' ? ADMIN_READ_ROUTE : ADMIN_WRITE_ROUTE,
      });
    }
  });

  it('records the contract when a route is registered and matches through Hono', async () => {
    let isolated: Hono<HonoContext> | undefined;
    const configure = (probe: Hono<HonoContext>) => {
      isolated = probe;
      registerAdminRoute(probe, 'GET', '/admin/registered-check/:id', ADMIN_READ_ROUTE, c =>
        c.json({})
      );
      registerAdminRoute(probe, 'POST', '/admin/literal.v1/meta', ADMIN_WRITE_ROUTE, c =>
        c.json({})
      );
    };
    expect(await resolveRoute(configure, 'GET', '/admin/registered-check/42')).toBe(
      ADMIN_READ_ROUTE
    );
    expect(await resolveRoute(configure, 'GET', '/admin/registered-check/42/extra')).toBeNull();
    expect(await resolveRoute(configure, 'POST', '/admin/registered-check/42')).toBeNull();
    expect(await resolveRoute(configure, 'POST', '/admin/literal.v1/meta')).toBe(ADMIN_WRITE_ROUTE);
    expect(await resolveRoute(configure, 'POST', '/admin/literalXv1/meta')).toBeNull();
    expect(
      isolated?.routes.some(
        route => route.method === 'GET' && route.path === '/admin/registered-check/:id'
      )
    ).toBe(true);
  });

  it('does not read the shared secret for a refused STS token', async () => {
    const sts = { getBundle: jest.fn() };
    const response = await call(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        ...env(),
        STS: sts as unknown as HonoContext['Bindings']['STS'],
      },
      '/admin/attribution-events',
      { authorization: 'Bearer not-a-jwt' }
    );
    expect(response.status).toBe(401);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('sts-only refusals', () => {
  it('accepts a valid read token with the read scope and no secret', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
    });
    expect(response.status).toBe(200);
    expect(
      fetchMock.mock.calls.some(
        ([input]) => String(input instanceof Request ? input.url : input) === JWKS_URL
      )
    ).toBe(true);
  });

  it('accepts a valid token on the delete route with the write scope', async () => {
    const response = await call(
      env(),
      '/admin/attribution/42',
      { authorization: `Bearer ${await token({}, 'web', ADMIN_WRITE_ROUTE.scope)}` },
      'DELETE'
    );
    expect(response.status).toBe(200);
  });

  /** A token that fails the STS checks: any refusal 4xx, never a legacy fallback. */
  async function expectRefused(overrides: Record<string, unknown>, scope?: string) {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token(overrides, 'web', scope)}`,
    });
    expect(response.status).toBeGreaterThanOrEqual(401);
    expect(response.status).toBeLessThan(500);
  }

  it.each([
    ['GET', READ, ADMIN_WRITE_ROUTE.scope, ADMIN_READ_ROUTE.scope],
    ['GET', DEBUG, ADMIN_WRITE_ROUTE.scope, ADMIN_READ_ROUTE.scope],
    ['DELETE', DELETE, ADMIN_READ_ROUTE.scope, ADMIN_WRITE_ROUTE.scope],
  ])('refuses the other registered scope on %s %s', async (method, path, actual, required) => {
    const response = await call(
      env(),
      path,
      { authorization: `Bearer ${await token({}, 'web', actual)}` },
      method
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'insufficient_scope', scope: required });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${required}", ${METADATA_CHALLENGE}`
    );
    expect(tracker.deleteAttribution).not.toHaveBeenCalled();
  });

  it('refuses a token with the wrong audience', async () => {
    await expectRefused({ aud: 'web' });
  });

  it('refuses an expired token', async () => {
    await expectRefused({ exp: 1, iat: 0 });
  });

  it('refuses a token from another issuer', async () => {
    await expectRefused({ iss: 'https://sts.example.test' });
  });

  it('refuses a token of another environment', async () => {
    await expectRefused({ env: 'development' });
  });

  it('refuses a token whose workload is not web', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token({}, 'kilo-chat')}`,
    });
    expect(response.status).toBe(403);
  });

  it('refuses both credentials together without running either check', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_request", ${METADATA_CHALLENGE}`
    );
  });

  it.each([HEALTH, ATTRIBUTIONS])('accepts a valid read token on %s', async path => {
    const response = await call(env(), path, { authorization: `Bearer ${await token()}` });
    expect(response.status).toBe(200);
  });
});

describe('sts-only', () => {
  it.each(ADMIN_ROUTES)('refuses the legacy secret on %s', async path => {
    const method = path === DELETE ? 'DELETE' : 'GET';
    const response = await call(env(), path, { 'X-Admin-Secret': LEGACY_SECRET }, method);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(`Bearer ${METADATA_CHALLENGE}`);
  });

  it.each(READ_ROUTES)('accepts a valid web read token on GET %s', async path => {
    const response = await call(env(), path, { authorization: `Bearer ${await token()}` });
    expect(response.status).toBe(200);
  });

  it('accepts a valid write token on the delete route', async () => {
    const response = await call(
      env(),
      DELETE,
      { authorization: `Bearer ${await token({}, 'web', ADMIN_WRITE_ROUTE.scope)}` },
      'DELETE'
    );
    expect(response.status).toBe(200);
  });

  it('accepts a valid token and serves the metadata document', async () => {
    const valid = await call(env(), '/admin/debug-data', {
      authorization: `Bearer ${await token()}`,
    });
    expect(valid.status).toBe(200);
    const metadata = await call(env(), METADATA_PATH);
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await metadata.json()).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      scopes_supported: [ADMIN_READ_ROUTE.scope, ADMIN_WRITE_ROUTE.scope],
    });
  });
});

it('admits a valid development STS token when development configures STS, and fails closed without STS config', async () => {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`) {
      return Response.json(signer.jwks);
    }
    return new Response(null, { status: 404 });
  });
  const configured = env({ ENVIRONMENT: 'development', STS_ENVIRONMENT: 'development' });
  const devBearer = await token({ iss: STS_ISSUERS.development, env: 'development' });
  const valid = await call(configured, READ, { authorization: `Bearer ${devBearer}` });
  const legacy = await call(configured, READ, { 'X-Admin-Secret': LEGACY_SECRET });
  const metadata = await call(configured, METADATA_PATH);
  expect(valid.status).toBe(200);
  expect(legacy.status).toBe(401);
  expect(metadata.status).toBe(200);
  expect(await metadata.json()).toMatchObject({
    resource: ORIGIN,
    authorization_servers: [STS_ISSUERS.development],
  });

  const unconfigured = env({ ENVIRONMENT: 'development', STS_ENVIRONMENT: undefined });
  expect((await call(unconfigured, READ, { 'X-Admin-Secret': LEGACY_SECRET })).status).toBe(500);
  expect((await call(unconfigured, METADATA_PATH)).status).toBe(404);
});

it('fails closed on every credential when the deployment environment does not match the STS environment', async () => {
  // Production pins `sts-only`, so the receiver builds a verifier before it reads a credential.
  // A mismatched `STS_ENVIRONMENT` leaves nothing to verify against, and a broken deployment
  // answers 500 to both credential families rather than admitting the legacy secret.
  const configured = env({ ENVIRONMENT: 'production', STS_ENVIRONMENT: 'development' });
  const claims = { env: 'development', iss: STS_ISSUERS.development };
  const bearer = await call(configured, READ, { authorization: `Bearer ${await token(claims)}` });
  const legacy = await call(configured, READ, { 'X-Admin-Secret': LEGACY_SECRET });
  for (const response of [bearer, legacy]) {
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'server_misconfigured' });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});
