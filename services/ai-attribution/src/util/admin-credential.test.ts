import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { Hono } from 'hono';
import type { HonoContext } from '../ai-attribution.worker';
import { adminAuthMiddleware } from './admin-auth';
import {
  ADMIN_READ_ROUTE,
  ADMIN_WRITE_ROUTE,
  AI_ATTRIBUTION_STS_AUDIENCE,
  adminReceiver,
  adminReceiverEnv,
  adminRouteFor,
} from './admin-credential';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '../test-support/sts-token-fixture';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const LEGACY_SECRET = 'local-test-admin-secret-value';
const ORIGIN = 'https://ai-attribution.kiloapps.io';

let signer: TestSigner;
let fetchMock: jest.SpyInstance;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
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

/** The middleware in front of the two routes, so a test asserts on its own guard only. */
function testApp() {
  const app = new Hono<HonoContext>();
  app.use('/admin/*', adminAuthMiddleware);
  app.get('/admin/attribution-events', c => c.json({ ok: true }));
  app.get('/admin/debug-data', c => c.json({ ok: true }));
  app.delete('/admin/attribution/:id', c => c.json({ ok: true }));
  app.get('/admin/health', c => c.json({ ok: true }));
  return app;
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
  return testApp().request(`${ORIGIN}${path}`, { method, headers }, envVars, ctx as never);
}

describe('selector', () => {
  it('defaults to legacy-only: an STS bearer alone is refused and no key set is fetched', async () => {
    const response = await call(env(), '/admin/attribution-events', {
      authorization: `Bearer ${await token()}`,
    });
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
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
    const secret = { get: jest.fn(async () => LEGACY_SECRET) };
    const response = await call(
      { ...env(DUAL), ADMIN_SECRET: secret },
      '/admin/attribution-events',
      { authorization: 'Bearer not-a-jwt' }
    );
    expect(response.status).toBe(401);
    expect(secret.get).not.toHaveBeenCalled();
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

  it('refuses a token with the wrong scope', async () => {
    await expectRefused({}, 'ai-attribution:elsewhere');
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
  });

  it('keeps the routes outside the contract legacy-only, never STS', async () => {
    const legacy = await call(env(DUAL), '/admin/health', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(legacy.status).toBe(200);
    const sts = await call(env(DUAL), '/admin/health', {
      authorization: `Bearer ${await token()}`,
    });
    expect(sts.status).toBe(401);
  });
});

describe('sts-only', () => {
  it('refuses the legacy secret', async () => {
    const response = await call(env(STS_ONLY), '/admin/attribution-events', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(401);
  });

  it('refuses an admin route with no STS contract', async () => {
    const response = await call(env(STS_ONLY), '/admin/health', {
      'X-Admin-Secret': LEGACY_SECRET,
    });
    expect(response.status).toBe(401);
  });

  it('accepts a valid token and serves the metadata document', async () => {
    const valid = await call(env(STS_ONLY), '/admin/debug-data', {
      authorization: `Bearer ${await token()}`,
    });
    expect(valid.status).toBe(200);
    const metadata = adminReceiver.protectedResourceMetadata(adminReceiverEnv(env(STS_ONLY)));
    expect(metadata?.status).toBe(200);
    expect(await metadata?.json()).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      scopes_supported: [ADMIN_READ_ROUTE.scope, ADMIN_WRITE_ROUTE.scope],
    });
  });
});
