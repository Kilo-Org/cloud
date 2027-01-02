import { testSts } from './sts-test-fixture';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
}));

vi.mock('./dos/SessionAccessCacheDO', () => ({
  SessionAccessCacheDO: class SessionAccessCacheDO {},
  getSessionAccessCacheDO: vi.fn(),
}));

vi.mock('./dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

import { app } from './index';
import { getSessionAccessCacheDO } from './dos/SessionAccessCacheDO';
import { getUserConnectionDO } from './dos/UserConnectionDO';
import {
  SESSION_ACCESS_INVALIDATE_SCOPE,
  SESSION_INGEST_STS_AUDIENCE,
  createInvalidateAuth,
  type InvalidateCredentialEnv,
} from './session-access-invalidate-auth';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const SECRET = 'synthetic-internal-value';
const ROUTE = '/internal/session-access/invalidate';
const METADATA_URL = 'https://ingest.kilosessions.ai/.well-known/oauth-protected-resource';
const BODY = JSON.stringify({
  kiloUserId: 'usr_removed',
  organizationId: '11111111-1111-4111-8111-111111111111',
});

let signer: TestSigner;
let prefixShapedStsSigner: TestSigner;
let invalidateOrganization: Mock<(organizationId: string) => Promise<undefined>>;

beforeAll(async () => {
  signer = await testSigner();
  prefixShapedStsSigner = await testSigner('uts-token-'.padEnd(43, 'A'));
});

beforeEach(() => {
  vi.resetAllMocks();
  resetInternalAuthObservation();
  invalidateOrganization = vi.fn(async () => undefined);
  vi.mocked(getSessionAccessCacheDO).mockReturnValue({
    invalidateOrganization,
  } as unknown as ReturnType<typeof getSessionAccessCacheDO>);
  vi.mocked(getUserConnectionDO).mockReturnValue({
    closeViewerSockets: vi.fn(async () => 0),
  } as unknown as ReturnType<typeof getUserConnectionDO>);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Serves the stand-in key set at the production STS issuer; records every outbound fetch. */
function stubFetch() {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url === JWKS_URL) {
        return Response.json({ keys: [...signer.jwks.keys, ...prefixShapedStsSigner.jwks.keys] });
      }
      return new Response('unexpected', { status: 599 });
    })
  );
  return urls;
}

/** The route's env with `vars`; `reads` counts every read of the shared secret. */
function makeEnv(vars: Record<string, string | undefined>) {
  let reads = 0;
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts({
      INTERNAL_API_SECRET: async () => {
        reads += 1;
        return SECRET;
      },
    }),
    ...vars,
  };
  return { env, reads: () => reads };
}

async function call(env: object, headers: Record<string, string>) {
  return await app.request(
    ROUTE,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: BODY },
    env
  );
}

/** A `session-ingest` token from `workload` for the invalidation scope, signed by `by`. */
async function token(
  overrides: Record<string, unknown> = {},
  workload = 'web',
  by: TestSigner = signer
) {
  return await signToken(by, {
    ...serviceClaims({
      issuer: ISSUER,
      workload,
      audience: SESSION_INGEST_STS_AUDIENCE,
      scope: SESSION_ACCESS_INVALIDATE_SCOPE,
    }),
    ...overrides,
  });
}

/** Every `kilo_internal_auth` line logged so far, parsed. */
function authLines(log: { mock: { calls: unknown[][] } }) {
  return log.mock.calls
    .map(([line]) => String(line))
    .filter(line => line.includes('"kilo_internal_auth"'))
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

describe('the invalidation route contract', () => {
  it('names the session-ingest audience and the invalidation scope', () => {
    expect(SESSION_INGEST_STS_AUDIENCE).toBe('session-ingest');
    expect(SESSION_ACCESS_INVALIDATE_SCOPE).toBe('session-ingest:session-access.invalidate');
  });
});

describe('invalidation credentials', () => {
  const vars = { STS_ENVIRONMENT: 'production' };

  it('admits a web token without reading the secret and logs the sts admission', async () => {
    const fetches = stubFetch();
    const log = vi.spyOn(console, 'log');
    const { env, reads } = makeEnv(vars);
    const bearer = await token();
    // The unsigned caller header names someone else; the line names the verified workload.
    const response = await call(env, {
      Authorization: `Bearer ${bearer}`,
      'x-kilo-caller': 'ai-gateway',
    });
    expect(response.status).toBe(204);
    expect(invalidateOrganization).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    expect(reads()).toBe(0);
    expect(fetches.every(url => url === JWKS_URL)).toBe(true);
    expect(authLines(log)).toEqual([
      {
        event: 'kilo_internal_auth',
        v: 1,
        receiver: 'session-ingest',
        route: 'cloud_agent_internal',
        auth: 'sts',
        caller: 'web',
        count: 1,
        minute: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(bearer);
  });

  it('admits a signed STS bearer whose 43-character kid starts with the UTS prefix', async () => {
    stubFetch();
    const { env, reads } = makeEnv(vars);
    const response = await call(env, {
      Authorization: `Bearer ${await token({}, 'web', prefixShapedStsSigner)}`,
    });
    expect(response.status).toBe(204);
    expect(reads()).toBe(0);
    expect(invalidateOrganization).toHaveBeenCalledOnce();
  });

  it('refuses the shared secret without reading it, with the STS challenge', async () => {
    stubFetch();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, reads } = makeEnv(vars);
    const response = await call(env, { 'X-Internal-Secret': SECRET });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(reads()).toBe(0);
    expect(invalidateOrganization).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<string>, number, string]>([
    [
      'another audience',
      () => token({ aud: 'web', scope: 'web:sts.canary' }),
      403,
      'insufficient_scope',
    ],
    [
      'another session-ingest scope',
      () => token({ scope: 'session-ingest:sessions.read' }),
      403,
      'insufficient_scope',
    ],
    ['a workload other than web', () => token({}, 'cloud-agent-next'), 403, 'insufficient_scope'],
    ['another environment', () => token({ env: 'development' }), 401, 'invalid_token'],
    ['another issuer', () => token({ iss: 'https://sts.example.test' }), 401, 'invalid_token'],
    [
      'an expired token',
      () => {
        const past = Math.floor(Date.now() / 1000) - 3_600;
        return token({ iat: past, exp: past + 300 });
      },
      401,
      'invalid_token',
    ],
    [
      'a forged signature',
      async () => token({}, 'web', await testSigner(signer.kid)),
      401,
      'invalid_token',
    ],
    ['a malformed token', async () => 'not.a.token', 401, 'invalid_token'],
    ['the shared secret sent as a bearer', async () => SECRET, 401, 'invalid_token'],
  ])('refuses %s', async (_label, make, status, error) => {
    stubFetch();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log');
    const { env, reads } = makeEnv(vars);
    const bearer = await make();
    const response = await call(env, { Authorization: `Bearer ${bearer}` });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(reads()).toBe(0);
    expect(invalidateOrganization).not.toHaveBeenCalled();
    expect(authLines(log)).toEqual([]);
    const logged = warn.mock.calls.map(([line]) => String(line)).join('\n');
    expect(logged).toContain('internal_receiver_sts_refused');
    expect(logged).not.toContain(bearer);
  });

  it('answers 503 with Retry-After while the STS key set is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 502 }))
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // A fresh guard holds its own verifier, so no key set held from another test serves it.
    const guard = createInvalidateAuth<{ Bindings: InvalidateCredentialEnv }>();
    const fresh = new Hono<{ Bindings: InvalidateCredentialEnv }>();
    fresh.post(ROUTE, guard, c => c.json({ ok: true }));
    const { env } = makeEnv(vars);
    const response = await fresh.request(
      ROUTE,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${await token()}`,
        },
        body: BODY,
      },
      env
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
    expect(invalidateOrganization).not.toHaveBeenCalled();
  });

  it('answers 500 when STS_ENVIRONMENT is missing or outside the set', async () => {
    stubFetch();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const environment of [undefined, 'prod', 'staging']) {
      const { env } = makeEnv({ STS_ENVIRONMENT: environment });
      const response = await call(env, { Authorization: `Bearer ${await token()}` });
      expect(response.status).toBe(500);
    }
    expect(invalidateOrganization).not.toHaveBeenCalled();
  });

  it('serves the metadata the challenge names, from configuration only', async () => {
    const fetches = stubFetch();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, reads } = makeEnv(vars);
    const metadata = await app.request(
      'https://attacker.example/.well-known/oauth-protected-resource',
      {},
      env
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource: 'https://ingest.kilosessions.ai',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: ['session-ingest:session-access.invalidate'],
    });
    expect(reads()).toBe(0);
    expect(fetches).toEqual([]);
    const challenge = await call(env, { Authorization: 'Bearer x' });
    expect(challenge.headers.get('www-authenticate')).toContain(
      `resource_metadata="${METADATA_URL}"`
    );
  });

  it('advertises both issuer families without reading either feed on a jointly configured origin', async () => {
    const fetches = stubFetch();
    const { env, reads } = makeEnv(vars);
    const fixture = await createUtsFixture('production');
    const metadata = await app.request(
      METADATA_URL,
      {},
      {
        ...env,
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      }
    );
    expect(metadata.status).toBe(200);
    const body = (await metadata.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
      scopes_supported: string[];
    };
    expect(body).toMatchObject({
      resource: 'https://ingest.kilosessions.ai',
      authorization_servers: [ISSUER, fixture.issuer],
      bearer_methods_supported: ['header'],
    });
    expect([...body.scopes_supported].sort()).toEqual(
      [
        'session-ingest:session-access.invalidate',
        'session-ingest:sessions.read',
        'session-ingest:sessions.write',
        'session-ingest:sessions.share',
        'session-ingest:sessions.diff',
        'session-ingest:sessions.delete-personal',
        'session-ingest:live.connect',
        'session-ingest:active-sessions.read',
        'session-ingest:live.register',
        'session-ingest:live.command',
        'session-ingest:instances.read',
        // Production requires STS without a selector, so the rename arm is ready and advertised.
        'session-ingest:sessions.rename-notify',
      ].sort()
    );
    expect(reads()).toBe(0);
    expect(fetches).toEqual([]);
    expect(fixture.calls).toEqual({ bootstrap: 0, jwks: 0, head: 0, list: 0 });
  });

  it('advertises scoped roster credentials', async () => {
    const fixture = await createUtsFixture('production');
    const { env } = makeEnv(vars);
    const metadata = await app.request(
      METADATA_URL,
      {},
      {
        ...env,
        WORKER_ENV: 'production',
        UTS_FEED: fixture.feed,
      }
    );

    expect(await metadata.json()).toMatchObject({
      scopes_supported: expect.arrayContaining([
        'session-ingest:active-sessions.read',
        'session-ingest:live.register',
        'session-ingest:live.command',
      ]),
    });
  });

  it('names the local origin and issuer when the deployment names the local STS', async () => {
    const { env } = makeEnv({
      ...vars,
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: 'http://localhost:8825',
    });
    const metadata = await app.request(
      'https://attacker.example/.well-known/oauth-protected-resource',
      {},
      env
    );
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: 'http://localhost:8821',
      authorization_servers: ['http://localhost:8825'],
    });
  });

  it('advertises both issuer families on the local development resource', async () => {
    const fetches = stubFetch();
    const { env, reads } = makeEnv({
      ...vars,
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: 'http://localhost:8825',
    });
    const fixture = await createUtsFixture('development');
    const dualEnv = {
      ...env,
      WORKER_ENV: 'development',
      UTS_FEED: fixture.feed,
    };
    const metadata = await app.request(
      'http://localhost:8821/.well-known/oauth-protected-resource',
      {},
      dualEnv
    );
    expect(metadata.status).toBe(200);
    const body = (await metadata.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(body).toMatchObject({
      resource: 'http://localhost:8821',
      authorization_servers: ['http://localhost:8825', fixture.issuer],
    });
    expect([...body.scopes_supported].sort()).toEqual(
      [
        'session-ingest:session-access.invalidate',
        'session-ingest:sessions.read',
        'session-ingest:sessions.write',
        'session-ingest:sessions.share',
        'session-ingest:sessions.diff',
        'session-ingest:sessions.delete-personal',
        'session-ingest:live.connect',
        'session-ingest:active-sessions.read',
        'session-ingest:live.register',
        'session-ingest:live.command',
        'session-ingest:instances.read',
        'session-ingest:sessions.rename-notify',
        'session-ingest:dev-connections.manage',
      ].sort()
    );
    expect(reads()).toBe(0);
    expect(fetches).toEqual([]);
    expect(fixture.calls).toEqual({ bootstrap: 0, jwks: 0, head: 0, list: 0 });
  });

  it('leaves the other internal routes on the shared secret', async () => {
    stubFetch();
    const { env } = makeEnv(vars);
    const response = await app.request(
      '/internal/session/ses_12345678901234567890123456/export',
      { headers: { Authorization: `Bearer ${await token()}`, 'X-Kilo-User-Id': 'usr_1' } },
      env
    );
    expect(response.status).toBe(401);
  });
});

describe('invalidation while the UTS user receiver is active', () => {
  it('refuses a UTS bearer before invalidation credentials', async () => {
    const fetches = stubFetch();
    const { env: vars, reads } = makeEnv({
      WORKER_ENV: 'production',
      STS_ENVIRONMENT: 'production',
    });
    const fixture = await createUtsFixture('production');
    const env = {
      ...vars,
      UTS_FEED: fixture.feed,
    };
    const minted = await fixture.mint({
      aud: 'session-ingest',
      scope: 'session-ingest:sessions.read',
    });
    const Authorization = `Bearer ${minted}`;

    expect((await call(env, { Authorization })).status).toBe(401);
    expect((await call(env, { Authorization, 'X-Internal-Secret': SECRET })).status).toBe(401);
    expect(reads()).toBe(0);
    expect(fetches).toEqual([]);
    expect(fixture.calls).toEqual({ bootstrap: 0, jwks: 0, head: 0, list: 0 });
    expect(invalidateOrganization).not.toHaveBeenCalled();
  });

  it('still admits a valid STS bearer', async () => {
    stubFetch();
    const { env: vars, reads } = makeEnv({
      WORKER_ENV: 'production',
      STS_ENVIRONMENT: 'production',
    });
    const fixture = await createUtsFixture('production');
    const env = {
      ...vars,
      UTS_FEED: fixture.feed,
    };
    const response = await call(env, { Authorization: `Bearer ${await token()}` });
    expect(response.status).toBe(204);
    expect(reads()).toBe(0);
    expect(invalidateOrganization).toHaveBeenCalledOnce();
    expect(fixture.calls).toEqual({ bootstrap: 0, jwks: 0, head: 0, list: 0 });
  });
});
