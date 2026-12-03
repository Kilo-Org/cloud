import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { clearSecretCacheForTest } from '@kilocode/worker-utils';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { STS_ISSUERS, isRegisteredStsScope } from '@kilocode/sts-contracts';
import type { AuthContext } from '../auth';
import { POST_AS_USER_STS, postAsUserAcceptance } from '../auth-internal';
import { registerInternalRoutes } from '../routes/internal';
import { serviceClaims, signToken, testSigner, type TestSigner } from './sts-token-fixture';

const SECRET = 'test-internal-value';
const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const ROUTE = '/internal/v1/post-message-as-user';
const METADATA_PATH = `/.well-known/oauth-protected-resource${ROUTE}`;

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  clearSecretCacheForTest();
  resetInternalAuthObservation();
});

it('names a scope the authoritative registry registers under its audience', () => {
  expect(isRegisteredStsScope(POST_AS_USER_STS.audience, POST_AS_USER_STS.scope)).toBe(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Serves the stand-in key set at the production STS issuer; records every outbound fetch. */
function stubFetch(): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url === JWKS_URL) return Response.json(signer.jwks);
      return new Response('unexpected', { status: 599 });
    })
  );
  return urls;
}

/** An env whose STS bundle records every fetch. */
function makeEnv(vars: Record<string, string> = {}) {
  let reads = 0;
  const env = {
    STS: {
      getBundle: async () => {
        reads += 1;
        return {
          status: 'ok',
          workload: 'kilo-chat',
          environment: 'production',
          etag: '"test-bundle-fixture"',
          stale: false,
          fetchedAt: '2026-12-02T00:00:00.000Z',
          secrets: { INTERNAL_API_SECRET: { value: SECRET, version: 1 } },
          missing: [],
        };
      },
    },
    ...vars,
  } as unknown as Env;
  return { env, reads: () => reads };
}

/**
 * The production internal routing (`registerInternalRoutes`), plus one internal route registered
 * after it, standing for any future internal route. The real handler answers a bodiless request
 * with 400 `invalid_request` before any other work, so that answer means auth admitted it.
 */
function app() {
  const hono = new Hono<{ Bindings: Env; Variables: AuthContext }>();
  registerInternalRoutes(hono);
  hono.post('/internal/v1/other', c => c.json({ ok: true }));
  return hono;
}

describe('post-as-user resource metadata', () => {
  it('uses the same Hono 404 as an unregistered path unless STS is configured', async () => {
    const urls = stubFetch();
    const configs: Record<string, string>[] = [
      STS_MODE,
      { ...STS_MODE, INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts' },
      { INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only' },
      { INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only', STS_ENVIRONMENT: 'prod' },
      { INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts', STS_ENVIRONMENT: 'staging' },
    ];
    const hono = app();
    for (const vars of configs) {
      const { env, reads } = makeEnv(vars);
      const res = await hono.request(METADATA_PATH, {}, env);
      const notFound = await hono.request('/not-registered', {}, env);
      expect(res.status, JSON.stringify(vars)).toBe(404);
      expect(await res.text()).toBe(await notFound.text());
      expect(res.headers.get('content-type')).toBe(notFound.headers.get('content-type'));
      expect(reads()).toBe(0);
    }
    expect(urls).toEqual([]);
  });

  it('names the local issuer when the deployment names the local STS', async () => {
    const { env } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'staging',
      STS_ISSUER: 'http://localhost:8825',
    });
    const res = await app().request(`https://other.test${METADATA_PATH}`, {}, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      resource: `http://localhost:8808${ROUTE}`,
      authorization_servers: ['http://localhost:8825'],
    });
  });

  it('requires STS in production whatever a legacy switch says', async () => {
    const urls = stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-only',
      STS_ENVIRONMENT: 'production',
    });
    const res = await app().request(`https://chat.kiloapps.io${METADATA_PATH}`, {}, env);
    expect(res.status).toBe(200);
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });

  it('publishes only static metadata under the production switches', async () => {
    const urls = stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'production',
    });
    const res = await app().request(`https://chat.kiloapps.io${METADATA_PATH}`, {}, env);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(Object.keys(JSON.parse(text) as Record<string, unknown>).sort()).toEqual([
      'authorization_servers',
      'resource',
      'scopes_supported',
    ]);
    expect(text).not.toContain(SECRET);
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });
});

async function expectAdmitted(res: Response) {
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_request' });
}

async function call(env: Env, headers: Record<string, string>, path = ROUTE) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  };
  const response = await app().request(path, { method: 'POST', headers }, env, ctx);
  await Promise.allSettled(pending);
  return response;
}

async function token(overrides: Record<string, unknown> = {}, workload = 'web') {
  return await signToken(signer, {
    ...serviceClaims({
      issuer: ISSUER,
      workload,
      audience: POST_AS_USER_STS.audience,
      scope: POST_AS_USER_STS.scope,
    }),
    ...overrides,
  });
}

/** Every `kilo_internal_auth` line written during the test, without its time fields. */
function observed(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls
    .map(([line]): Record<string, unknown> => {
      try {
        return typeof line === 'string' ? (JSON.parse(line) as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })
    .filter(line => line.event === 'kilo_internal_auth')
    .map(({ receiver, route, auth, caller }) => ({ receiver, route, auth, caller }));
}

const STS_MODE = { STS_ENVIRONMENT: 'production' };

describe('postAsUserAcceptance', () => {
  it('reads unset or empty as legacy-only and refuses a value outside the closed set', () => {
    expect(postAsUserAcceptance(undefined)).toEqual({ legacy: true, sts: false });
    expect(postAsUserAcceptance('')).toEqual({ legacy: true, sts: false });
    expect(postAsUserAcceptance('legacy-and-sts')).toEqual({ legacy: true, sts: true });
    expect(postAsUserAcceptance('sts-only')).toEqual({ legacy: false, sts: true });
    expect(postAsUserAcceptance('disabled')).toEqual({ legacy: false, sts: false });
    expect(postAsUserAcceptance('sts')).toBeNull();
    expect(postAsUserAcceptance('toString')).toBeNull();
  });
});

describe('internal auth, default legacy-only', () => {
  it('refuses a missing key with 403 before any secret read or fetch', async () => {
    const urls = stubFetch();
    const { env, reads } = makeEnv();
    const res = await call(env, {});
    expect(res.status).toBe(403);
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });

  it('refuses a wrong key with 403', async () => {
    const { env } = makeEnv();
    const res = await call(env, { 'x-internal-api-key': 'wrong' });
    expect(res.status).toBe(403);
  });

  it('accepts the key under the existing `internal` label and ignores a bearer', async () => {
    const urls = stubFetch();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env } = makeEnv();
    const res = await call(env, {
      'x-internal-api-key': SECRET,
      authorization: `Bearer ${await token()}`,
      'x-kilo-caller': 'web',
    });
    await expectAdmitted(res);
    expect(urls).toEqual([]);
    expect(observed(log)).toEqual([
      { receiver: 'kilo-chat', route: 'internal', auth: 'legacy_shared_secret', caller: 'web' },
    ]);
  });

  it('stays dormant: a valid web token alone is refused, with no fetch or read', async () => {
    const urls = stubFetch();
    const { env, reads } = makeEnv();
    const res = await call(env, { authorization: `Bearer ${await token()}` });
    expect(res.status).toBe(403);
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });

  it('keeps every other internal path, including later routes, on the legacy check', async () => {
    const urls = stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only',
      ...STS_MODE,
    });
    expect((await call(env, {}, '/internal/v1/other')).status).toBe(403);
    expect(reads()).toBe(0);
    const accepted = await call(env, { 'x-internal-api-key': SECRET }, '/internal/v1/other');
    expect(accepted.status).toBe(200);
    expect(urls).toEqual([]);
  });
});

describe('internal auth, configuration', () => {
  it('answers 500 for an unknown mode without reading the secret', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { env, reads } = makeEnv({ INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts' });
    const res = await call(env, { 'x-internal-api-key': SECRET });
    expect(res.status).toBe(500);
    expect(reads()).toBe(0);
  });

  it('refuses both credentials when disabled', async () => {
    const { env, reads } = makeEnv({ INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'disabled' });
    const res = await call(env, { 'x-internal-api-key': SECRET });
    expect(res.status).toBe(403);
    expect(reads()).toBe(0);
  });

  it('answers 500 without a valid STS environment or an origin there', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const urls = stubFetch();
    const varSets: Record<string, string>[] = [
      {},
      { STS_ENVIRONMENT: 'prod' },
      { STS_ENVIRONMENT: 'staging' },
    ];
    for (const vars of varSets) {
      const { env } = makeEnv({ INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only', ...vars });
      const res = await call(env, { authorization: `Bearer ${await token()}` });
      expect(res.status).toBe(500);
    }
    expect(urls).toEqual([]);
  });
});

describe('internal auth, STS modes', () => {
  it('refuses a request carrying both credentials, reading nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const urls = stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      ...STS_MODE,
    });
    const res = await call(env, {
      'x-internal-api-key': SECRET,
      authorization: `Bearer ${await token()}`,
    });
    expect(res.status).toBe(400);
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });

  it('runs the legacy check without a bearer in legacy-and-sts, under the route label', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      STS_ENVIRONMENT: 'staging',
    });
    expect((await call(env, {})).status).toBe(403);
    expect(reads()).toBe(0);
    const res = await call(env, { 'x-internal-api-key': SECRET, 'x-kilo-caller': 'web' });
    await expectAdmitted(res);
    expect(observed(log)).toEqual([
      {
        receiver: 'kilo-chat',
        route: 'post_message_as_user',
        auth: 'legacy_shared_secret',
        caller: 'web',
      },
    ]);
  });

  it('challenges missing bearers in sts-only with a resolvable resource document', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const urls = stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only',
      ...STS_MODE,
    });
    const headerSets: Record<string, string>[] = [{}, { 'x-internal-api-key': SECRET }];
    for (const headers of headerSets) {
      const res = await call(env, headers);
      expect(res.status).toBe(401);
      const url = res.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
      if (url === undefined) throw new Error('missing resource metadata URL');
      expect(url).toBe(`https://chat.kiloapps.io${METADATA_PATH}`);
      const metadata = await app().request(url, {}, env);
      expect(metadata.status).toBe(200);
      expect(metadata.headers.get('cache-control')).toBe('no-store');
      expect(await metadata.json()).toEqual({
        resource: `https://chat.kiloapps.io${ROUTE}`,
        authorization_servers: [ISSUER],
        scopes_supported: ['kilo-chat:messages.post-as-user'],
      });
    }
    expect(reads()).toBe(0);
    expect(urls).toEqual([]);
  });

  it('refuses an invalid bearer in legacy-and-sts with no fallback to the secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      ...STS_MODE,
    });
    const res = await call(env, { authorization: `Bearer ${SECRET}` });
    expect(res.status).toBe(401);
    expect(reads()).toBe(0);
  });

  it('never lets another request form reach the handler past sts-only with the secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = makeEnv({ INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only', ...STS_MODE });
    const forms = [
      ROUTE,
      `${ROUTE}?x=1`,
      `${ROUTE}/`,
      '/internal/v1/post%2Dmessage-as-user',
      '/internal/v1/POST-MESSAGE-AS-USER',
      '/internal//v1/post-message-as-user',
      '//internal/v1/post-message-as-user',
      '/internal/v1/./post-message-as-user',
      '/internal/v1/x/../post-message-as-user',
    ];
    for (const path of forms) {
      const res = await call(env, { 'x-internal-api-key': SECRET }, path);
      // 401: the operation's own STS guard; 404: no handler, after at most the legacy wildcard.
      expect([401, 404], path).toContain(res.status);
    }
  });
});

/** The authoritative `STS_SCOPE_REGISTRY` registers the route's scope under `kilo-chat`. */
describe('internal auth, STS with the registered scope', () => {
  it('admits a web token in legacy-and-sts without reading the secret', async () => {
    const urls = stubFetch();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      ...STS_MODE,
    });
    const res = await call(env, { authorization: `Bearer ${await token()}` });
    await expectAdmitted(res);
    expect(reads()).toBe(0);
    expect(urls.every(url => url === JWKS_URL)).toBe(true);
    expect(observed(log)).toEqual([
      { receiver: 'kilo-chat', route: 'post_message_as_user', auth: 'sts', caller: 'web' },
    ]);
  });

  it('accepts a web token, reads no secret, and counts it under fixed labels', async () => {
    stubFetch();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only',
      ...STS_MODE,
    });
    const res = await call(env, {
      authorization: `Bearer ${await token()}`,
      'x-kilo-caller': 'kiloclaw',
    });
    await expectAdmitted(res);
    expect(reads()).toBe(0);
    expect(observed(log)).toEqual([
      { receiver: 'kilo-chat', route: 'post_message_as_user', auth: 'sts', caller: 'web' },
    ]);
  });

  it('refuses another workload with 403 insufficient_scope', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      ...STS_MODE,
    });
    const res = await call(env, { authorization: `Bearer ${await token({}, 'kiloclaw')}` });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'insufficient_scope',
      scope: POST_AS_USER_STS.scope,
    });
    expect(reads()).toBe(0);
  });

  it('refuses a wrong audience, scope, issuer, environment or an expired token', async () => {
    // workers-tagged-logger writes every level through console.log.
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    stubFetch();
    const { env, reads } = makeEnv({
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      ...STS_MODE,
    });
    const now = Math.floor(Date.now() / 1000);
    const cases: [Record<string, unknown>, number, string][] = [
      [{ aud: 'web', scope: 'web:usage.record' }, 403, 'audience'],
      [{ scope: 'kilo-chat:chat.use' }, 403, 'scope_unknown'],
      [{ iss: STS_ISSUERS.staging }, 401, 'issuer'],
      [{ env: 'staging' }, 401, 'environment'],
      [{ iat: now - 900, exp: now - 600 }, 401, 'expired'],
    ];
    for (const [overrides, status, reason] of cases) {
      warn.mockClear();
      const res = await call(env, { authorization: `Bearer ${await token(overrides)}` });
      expect(res.status, reason).toBe(status);
      expect(JSON.stringify(warn.mock.calls), reason).toContain(reason);
    }
    expect(reads()).toBe(0);
  });
});
