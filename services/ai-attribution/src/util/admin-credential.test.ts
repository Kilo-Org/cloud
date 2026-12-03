import { STS_ISSUERS } from '@kilocode/sts-contracts';
import app, { type HonoContext } from '../ai-attribution.worker';
import {
  ADMIN_READ_ROUTE,
  ADMIN_WRITE_ROUTE,
  AI_ATTRIBUTION_STS_AUDIENCE,
  adminRouteFor,
} from './admin-credential';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '../test-support/sts-token-fixture';
import { stsBinding } from '../test-support/sts';

jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), { virtual: true });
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
const READ = '/admin/attribution-events';
const DEBUG = '/admin/debug-data';
const DELETE = '/admin/attribution/42';
const LEGACY_ROUTES = ['/admin/health', '/admin/attributions'];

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
    ENVIRONMENT: 'production',
    ADMIN_SECRET: { get: async () => LEGACY_SECRET },
    STS: stsBinding({ AI_ATTRIBUTION_ADMIN_SECRET: LEGACY_SECRET }),
    ATTRIBUTION_TRACKER: { idFromName: (name: string) => name, get: () => tracker },
    ...vars,
  } as unknown as HonoContext['Bindings'];
}

const DUAL = {
  AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT: 'legacy-and-sts',
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: ORIGIN,
};
const STS_ONLY = {
  AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT: 'sts-only',
  STS_ENVIRONMENT: 'production',
  STS_RESOURCE_ORIGIN: ORIGIN,
};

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

describe('selector', () => {
  it('defaults to legacy-only: an STS bearer alone is refused and no key set is fetched', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
    });
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await call(env(), METADATA_PATH)).status).toBe(404);
  });

  it('stands in front of exactly the two web-called read routes and the one delete', () => {
    expect(adminRouteFor('GET', '/admin/attribution-events')).toBe(ADMIN_READ_ROUTE);
    expect(adminRouteFor('GET', '/admin/debug-data')).toBe(ADMIN_READ_ROUTE);
    expect(adminRouteFor('DELETE', '/admin/attribution/42')).toBe(ADMIN_WRITE_ROUTE);
    expect(adminRouteFor('GET', '/admin/attributions')).toBeNull();
    expect(adminRouteFor('GET', '/admin/health')).toBeNull();
    expect(adminRouteFor('DELETE', '/admin/attribution-events')).toBeNull();
  });

  it('does not read the shared secret for a refused STS token', async () => {
    const sts = { getBundle: jest.fn() };
    const response = await call(
      { ...env(DUAL), STS: sts as unknown as HonoContext['Bindings']['STS'] },
      '/admin/attribution-events',
      { authorization: 'Bearer not-a-jwt' }
    );
    expect(response.status).toBe(401);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});

describe('legacy-and-sts', () => {
  it('accepts the legacy secret alone, unchanged', async () => {
    const response = await call(env(DUAL), '/admin/attribution-events', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a wrong legacy secret', async () => {
    const response = await call(env(DUAL), '/admin/attribution-events', {
      'X-Admin-Secret': 'not-the-secret',
    });
    expect(response.status).toBe(401);
  });

  it('accepts a valid read token with the read scope and no secret', async () => {
    const response = await call(env(DUAL), '/admin/attribution-events', {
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
      env(DUAL),
      '/admin/attribution/42',
      { authorization: `Bearer ${await token({}, 'web', ADMIN_WRITE_ROUTE.scope)}` },
      'DELETE'
    );
    expect(response.status).toBe(200);
  });

  /** A token that fails the STS checks: any refusal 4xx, never a legacy fallback. */
  async function expectRefused(overrides: Record<string, unknown>, scope?: string) {
    const response = await call(env(DUAL), '/admin/attribution-events', {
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
      env(DUAL),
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
    await expectRefused({ iss: STS_ISSUERS.staging });
  });

  it('refuses a token of another environment', async () => {
    await expectRefused({ env: 'staging' });
  });

  it('refuses a token whose workload is not web', async () => {
    const response = await call(env(DUAL), '/admin/attribution-events', {
      authorization: `Bearer ${await token({}, 'kilo-chat')}`,
    });
    expect(response.status).toBe(403);
  });

  it('refuses both credentials together without running either check', async () => {
    const response = await call(env(DUAL), '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_request", ${METADATA_CHALLENGE}`
    );
  });

  it.each(LEGACY_ROUTES)('keeps %s legacy-only', async path => {
    const legacy = await call(env(DUAL), path, { 'X-Admin-Secret': LEGACY_SECRET });
    expect(legacy.status).toBe(200);
    const sts = await call(env(DUAL), path, { authorization: `Bearer ${await token()}` });
    expect(sts.status).toBe(401);
    expect(sts.headers.get('www-authenticate')).toBeNull();
  });
});

describe('sts-only', () => {
  it('refuses the legacy secret', async () => {
    const response = await call(env(STS_ONLY), '/admin/attribution-events', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(`Bearer ${METADATA_CHALLENGE}`);
  });

  it.each(LEGACY_ROUTES)('refuses legacy credentials on %s', async path => {
    const response = await call(env(STS_ONLY), path, {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(401);
  });

  it('accepts a valid token and serves the metadata document', async () => {
    const valid = await call(env(STS_ONLY), '/admin/debug-data', {
      authorization: `Bearer ${await token()}`,
    });
    expect(valid.status).toBe(200);
    const metadata = await call(env(STS_ONLY), METADATA_PATH);
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await metadata.json()).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      scopes_supported: [ADMIN_READ_ROUTE.scope, ADMIN_WRITE_ROUTE.scope],
    });
  });
});

it.each([
  ['development', 'production'],
  ['development', 'staging'],
  ['production', 'staging'],
])('does not enable STS for deployment %s and issuer environment %s', async (deployment, sts) => {
  const configured = env({ ...DUAL, ENVIRONMENT: deployment, STS_ENVIRONMENT: sts });
  const claims = { env: sts, iss: sts === 'production' ? ISSUER : STS_ISSUERS.staging };
  const response = await call(configured, READ, { authorization: `Bearer ${await token(claims)}` });
  const legacy = await call(configured, READ, { 'X-Admin-Secret': LEGACY_SECRET });
  const metadata = await call(configured, METADATA_PATH);
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'server_misconfigured' });
  expect(legacy.status).toBe(200);
  expect(metadata.status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  ['disabled', 401],
  ['LEGACY-AND-STS', 500],
])('refuses all admin routes in mode %s and does not advertise STS', async (mode, status) => {
  const configured = env({ ...DUAL, AI_ATTRIBUTION_ADMIN_CREDENTIAL_ACCEPT: mode });
  const credentials = { authorization: `Bearer ${await token()}`, 'X-Admin-Secret': LEGACY_SECRET };
  const responses = await Promise.all([
    call(configured, READ, credentials),
    call(configured, DEBUG, credentials),
    call(configured, DELETE, credentials, 'DELETE'),
    ...LEGACY_ROUTES.map(path => call(configured, path, credentials)),
  ]);
  expect(responses.map(response => response.status)).toEqual([
    status,
    status,
    status,
    status,
    status,
  ]);
  expect((await call(configured, METADATA_PATH)).status).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(tracker.deleteAttribution).not.toHaveBeenCalled();
});
