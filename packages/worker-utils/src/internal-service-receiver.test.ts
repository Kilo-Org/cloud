import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_NOTIFICATIONS_INTERNAL_CALL,
} from '@kilocode/sts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { resetInternalAuthObservation } from './internal-auth-observation';
import {
  createInternalServiceReceiver,
  internalCredentialAcceptance,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from './internal-service-receiver';

const ISSUER = STS_ISSUERS.staging;
const ORIGIN = 'https://notifications.test';
const SECRET = 'legacy-shared-secret-value';
const ROUTE: InternalRouteContract & { legacyHeader: string } = {
  label: 'dispatch',
  scope: STS_NOTIFICATIONS_INTERNAL_CALL.scope,
  workloads: ['web'],
  legacyHeader: 'X-Internal-Secret',
};

let privateKey: CryptoKey;
let kid: string;
let jwks: { keys: Record<string, unknown>[] };

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateKey = pair.privateKey;
  const exported = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(exported);
  jwks = { keys: [{ ...exported, kid, alg: 'EdDSA', use: 'sig' }] };
});

async function token(overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    exp: now + 300,
    aud: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
    sub: 'service:web',
    client_id: 'web',
    iat: now,
    jti: crypto.randomUUID(),
    scope: ROUTE.scope,
    req: 'web',
    env: 'staging',
    ...overrides,
  })
    .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
    .sign(privateKey);
}

function env(mode?: string): InternalReceiverEnv {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: mode,
    STS_ENVIRONMENT: 'staging',
    STS_RESOURCE_ORIGIN: ORIGIN,
  };
}

function request(headers: Record<string, string>): Request {
  return new Request(`${ORIGIN}/internal/v1/dispatch`, { method: 'POST', headers });
}

/** The Worker's legacy check: admits exactly the shared secret. */
function legacyFor(req: Request) {
  return vi.fn(async () =>
    req.headers.get(ROUTE.legacyHeader) === SECRET
      ? null
      : Response.json({ error: 'Unauthorized' }, { status: 401 })
  );
}

const options = { waitUntil: () => {} };
let logs: string[];
let fetchMock: Mock;

beforeEach(() => {
  resetInternalAuthObservation();
  logs = [];
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    });
  }
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/jwks.json`) return Response.json(jwks);
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function receiver() {
  return createInternalServiceReceiver({
    receiver: 'notifications',
    audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
    routes: [ROUTE],
  });
}

function stsLines(): Record<string, unknown>[] {
  return logs
    .filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.event === 'kilo_internal_auth' && line.auth === 'sts');
}

describe('legacy-only (and unset)', () => {
  it.each([undefined, '', 'legacy-only'])('runs the legacy check unchanged for %j', async mode => {
    const bearer = await token();
    const req = request({ [ROUTE.legacyHeader]: SECRET, authorization: `Bearer ${bearer}` });
    const legacy = legacyFor(req);
    expect(await receiver().admit(req, env(mode), ROUTE, legacy, options)).toBeNull();
    expect(legacy).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();

    const bad = request({ [ROUTE.legacyHeader]: 'wrong' });
    const refused = await receiver().admit(bad, env(mode), ROUTE, legacyFor(bad), options);
    expect(refused?.status).toBe(401);
  });

  it('builds nothing and reads no STS setting', async () => {
    const req = request({ [ROUTE.legacyHeader]: SECRET });
    const result = await receiver().admit(req, {}, ROUTE, legacyFor(req), options);
    expect(result).toBeNull();
    expect(receiver().protectedResourceMetadata({})).toBeNull();
  });
});

describe('closed set', () => {
  it('refuses an unknown mode with 500', async () => {
    const req = request({ [ROUTE.legacyHeader]: SECRET });
    const legacy = legacyFor(req);
    expect((await receiver().admit(req, env('sts'), ROUTE, legacy, options))?.status).toBe(500);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('refuses everything when disabled', async () => {
    const req = request({ [ROUTE.legacyHeader]: SECRET });
    const legacy = legacyFor(req);
    expect((await receiver().admit(req, env('disabled'), ROUTE, legacy, options))?.status).toBe(
      401
    );
    expect(legacy).not.toHaveBeenCalled();
  });

  it('answers 500 for an STS request without a valid STS environment or origin', async () => {
    const req = request({ authorization: `Bearer ${await token()}` });
    const noEnv = { ...env('legacy-and-sts'), STS_ENVIRONMENT: undefined };
    expect((await receiver().admit(req, noEnv, ROUTE, legacyFor(req), options))?.status).toBe(500);
    const httpOrigin = { ...env('legacy-and-sts'), STS_RESOURCE_ORIGIN: 'http://x.test' };
    expect((await receiver().admit(req, httpOrigin, ROUTE, legacyFor(req), options))?.status).toBe(
      500
    );
  });

  it('accepts a loopback http origin in any configured environment', async () => {
    const loopback = { ...env('legacy-and-sts'), STS_RESOURCE_ORIGIN: 'http://127.0.0.1:8825' };
    const req = request({ authorization: `Bearer ${await token()}` });
    expect(await receiver().admit(req, loopback, ROUTE, legacyFor(req), options)).toBeNull();

    const metadata = receiver().protectedResourceMetadata(loopback);
    expect(metadata?.status).toBe(200);
    expect(await metadata?.json()).toMatchObject({
      resource: 'http://127.0.0.1:8825',
      authorization_servers: [STS_ISSUERS.staging],
    });
  });

  it('uses the loopback issuer only for a loopback development receiver', async () => {
    const issuer = 'http://localhost:8825';
    const resource = 'http://localhost:8804';
    const local = {
      ...env(),
      WORKER_ENV: 'development',
      STS_ISSUER: issuer,
      STS_RESOURCE_ORIGIN: resource,
    };
    fetchMock.mockImplementation(
      async (input: string) =>
        new Response(JSON.stringify(jwks), {
          status: input === `${issuer}/.well-known/jwks.json` ? 200 : 404,
        })
    );
    const r = receiver();
    const req = request({ authorization: `Bearer ${await token({ iss: issuer })}` });
    expect(await r.admitSts(req, local, ROUTE, options)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      `${issuer}/.well-known/jwks.json`,
      expect.objectContaining({ redirect: 'manual' })
    );
    expect(await r.stsProtectedResourceMetadata(local)?.json()).toMatchObject({
      resource,
      authorization_servers: [issuer],
    });

    fetchMock.mockClear();
    const noLocalIssuer = { ...local, STS_ISSUER: ISSUER };
    expect((await r.admitSts(req, noLocalIssuer, ROUTE, options))?.status).toBe(500);
    expect(r.stsProtectedResourceMetadata(noLocalIssuer)).toBeNull();
    expect(
      (await r.admitSts(req, { ...local, STS_RESOURCE_ORIGIN: ORIGIN }, ROUTE, options))?.status
    ).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('legacy-and-sts', () => {
  it('accepts the legacy secret alone', async () => {
    const req = request({ [ROUTE.legacyHeader]: SECRET });
    const legacy = legacyFor(req);
    expect(await receiver().admit(req, env('legacy-and-sts'), ROUTE, legacy, options)).toBeNull();
    expect(legacy).toHaveBeenCalledOnce();
  });

  it('accepts an STS token alone and logs one sts admission line', async () => {
    const req = request({ authorization: `Bearer ${await token()}` });
    const legacy = legacyFor(req);
    expect(await receiver().admit(req, env('legacy-and-sts'), ROUTE, legacy, options)).toBeNull();
    expect(legacy).not.toHaveBeenCalled();
    expect(stsLines()).toEqual([
      expect.objectContaining({
        event: 'kilo_internal_auth',
        receiver: 'notifications',
        route: 'dispatch',
        auth: 'sts',
        caller: 'web',
        count: 1,
      }),
    ]);
  });

  it('refuses both credentials together without running either check', async () => {
    const req = request({
      authorization: `Bearer ${await token()}`,
      [ROUTE.legacyHeader]: SECRET,
    });
    const legacy = legacyFor(req);
    const result = await receiver().admit(req, env('legacy-and-sts'), ROUTE, legacy, options);
    expect(result?.status).toBe(400);
    expect(legacy).not.toHaveBeenCalled();
    expect(stsLines()).toEqual([]);
  });

  it('refuses a malformed token and never retries it as legacy', async () => {
    const req = request({ authorization: 'Bearer not-a-jwt' });
    const legacy = legacyFor(req);
    const result = await receiver().admit(req, env('legacy-and-sts'), ROUTE, legacy, options);
    expect(result?.status).toBe(401);
    expect(legacy).not.toHaveBeenCalled();
  });
});

describe('sts-only', () => {
  it('refuses the legacy secret', async () => {
    const req = request({ [ROUTE.legacyHeader]: SECRET });
    const legacy = legacyFor(req);
    const result = await receiver().admit(req, env('sts-only'), ROUTE, legacy, options);
    expect(result?.status).toBe(401);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('accepts a valid STS token', async () => {
    const req = request({ authorization: `Bearer ${await token()}` });
    expect(await receiver().admit(req, env('sts-only'), ROUTE, legacyFor(req), options)).toBeNull();
  });

  it.each([
    ['wrong audience', { aud: 'session-sync' }],
    ['wrong scope', { scope: 'notifications:other.call' }],
    [
      'expired',
      { exp: Math.floor(Date.now() / 1000) - 600, iat: Math.floor(Date.now() / 1000) - 900 },
    ],
    ['wrong issuer', { iss: STS_ISSUERS.production }],
    ['wrong environment', { env: 'production' }],
  ])('refuses a token with the %s', async (_name, overrides) => {
    const req = request({ authorization: `Bearer ${await token(overrides)}` });
    const legacy = legacyFor(req);
    const result = await receiver().admit(req, env('sts-only'), ROUTE, legacy, options);
    expect(result?.status).toBeGreaterThanOrEqual(401);
    expect(result?.status).toBeLessThan(500);
    expect(legacy).not.toHaveBeenCalled();
    expect(stsLines()).toEqual([]);
  });

  it('adds the local driver workload to the deployed senders against the loopback issuer', async () => {
    const localIssuer = 'http://localhost:8825';
    const localOrigin = 'http://localhost:8804';
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (
        url === `${localIssuer}/.well-known/jwks.json` ||
        url === `${ISSUER}/.well-known/jwks.json`
      ) {
        return Response.json(jwks);
      }
      return new Response(null, { status: 404 });
    });
    const route: InternalRouteContract = {
      ...ROUTE,
      workloads: ['web'],
      localWorkloads: ['dev-stack'],
    };
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [route],
    });
    const local = {
      ...env('sts-only'),
      WORKER_ENV: 'development',
      STS_ISSUER: localIssuer,
      STS_RESOURCE_ORIGIN: localOrigin,
    };
    const driver = await token({
      iss: localIssuer,
      sub: 'service:dev-stack',
      client_id: 'dev-stack',
      req: 'dev-stack',
    });
    const driverRequest = request({ authorization: `Bearer ${driver}` });
    expect(await r.admitSts(driverRequest, local, route, options)).toBeNull();

    // Locally, the deployed sender is still admitted...
    const web = await token({ iss: localIssuer });
    const webRequest = request({ authorization: `Bearer ${web}` });
    expect(await r.admitSts(webRequest, local, route, options)).toBeNull();

    // ...and a deployed receiver never admits the local driver.
    const deployedWeb = await token();
    const deployedWebRequest = request({ authorization: `Bearer ${deployedWeb}` });
    expect(
      await r.admit(
        deployedWebRequest,
        env('sts-only'),
        route,
        legacyFor(deployedWebRequest),
        options
      )
    ).toBeNull();
    const deployedDriver = await token({
      sub: 'service:dev-stack',
      client_id: 'dev-stack',
      req: 'dev-stack',
    });
    const deployedDriverRequest = request({ authorization: `Bearer ${deployedDriver}` });
    expect(
      (
        await r.admit(
          deployedDriverRequest,
          env('sts-only'),
          route,
          legacyFor(deployedDriverRequest),
          options
        )
      )?.status
    ).toBe(403);
  });

  it('refuses a workload the route does not list', async () => {
    const other = await token({
      sub: 'service:kilo-chat',
      client_id: 'kilo-chat',
      req: 'kilo-chat',
    });
    const req = request({ authorization: `Bearer ${other}` });
    const result = await receiver().admit(req, env('sts-only'), ROUTE, legacyFor(req), options);
    expect(result?.status).toBe(403);
    expect(stsLines()).toEqual([]);
  });
});

describe('logs', () => {
  it('never contain the token or the secret', async () => {
    const bearer = await token();
    const expired = await token({ exp: 1, iat: 0 });
    const r = receiver();
    for (const headers of [
      { authorization: `Bearer ${bearer}` },
      { authorization: `Bearer ${expired}` },
      { authorization: `Bearer ${bearer}`, [ROUTE.legacyHeader]: SECRET },
      { [ROUTE.legacyHeader]: SECRET },
    ]) {
      for (const mode of ['legacy-and-sts', 'sts-only']) {
        const req = request(headers);
        await r.admit(req, env(mode), ROUTE, legacyFor(req), options);
      }
    }
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(bearer);
    expect(all).not.toContain(expired);
    expect(all).not.toContain(SECRET);
  });
});

describe('internalCredentialAcceptance', () => {
  it.each([
    { mode: undefined, expected: { legacy: false, sts: true } },
    { mode: '', expected: { legacy: false, sts: true } },
    { mode: 'legacy-only', expected: { legacy: false, sts: true } },
    { mode: 'legacy-and-sts', expected: { legacy: false, sts: true } },
    { mode: 'sts-only', expected: { legacy: false, sts: true } },
    { mode: 'disabled', expected: { legacy: false, sts: false } },
  ])('pins $mode to STS in production', ({ mode, expected }) => {
    expect(internalCredentialAcceptance(mode, { production: true })).toEqual(expected);
  });

  it('refuses a value outside the closed set in production, never a default', () => {
    expect(internalCredentialAcceptance('both', { production: true })).toBeNull();
  });

  it('leaves a non-production deployment to its selector', () => {
    expect(internalCredentialAcceptance(undefined)).toEqual({ legacy: true, sts: false });
    expect(internalCredentialAcceptance('')).toEqual({ legacy: true, sts: false });
    expect(internalCredentialAcceptance('legacy-and-sts')).toEqual({ legacy: true, sts: true });
    expect(internalCredentialAcceptance('both')).toBeNull();
  });
});

describe('protected-resource metadata', () => {
  it('lists the origin, issuer and scopes only in an STS mode', async () => {
    expect(receiver().protectedResourceMetadata(env('legacy-only'))).toBeNull();
    const response = receiver().protectedResourceMetadata(env('legacy-and-sts'));
    expect(await response?.json()).toEqual({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [ROUTE.scope],
    });
  });

  it('serves at the root path and names it in every challenge by default', async () => {
    const r = receiver();
    expect(r.metadataPath).toBe('/.well-known/oauth-protected-resource');
    const req = request({ authorization: 'Bearer not-a-jwt' });
    const refused = await r.admit(req, env('sts-only'), ROUTE, legacyFor(req), options);
    expect(refused?.headers.get('www-authenticate')).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`
    );
  });

  it('moves a path resource to its RFC 9728 path-specific URL, challenges included', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      resourcePath: '/internal',
    });
    const pathMetadata = `${ORIGIN}/.well-known/oauth-protected-resource/internal`;
    expect(r.metadataPath).toBe('/.well-known/oauth-protected-resource/internal');
    expect(await r.protectedResourceMetadata(env('legacy-and-sts'))?.json()).toEqual({
      resource: `${ORIGIN}/internal`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [ROUTE.scope],
    });
    expect(r.protectedResourceMetadata(env('legacy-only'))).toBeNull();

    const malformed = request({ authorization: 'Bearer not-a-jwt' });
    const refused = await r.admit(malformed, env('sts-only'), ROUTE, legacyFor(malformed), options);
    expect(refused?.status).toBe(401);
    expect(refused?.headers.get('www-authenticate')).toContain(
      `resource_metadata="${pathMetadata}"`
    );

    const mixed = request({ authorization: 'Bearer x', [ROUTE.legacyHeader]: SECRET });
    const twice = await r.admit(mixed, env('legacy-and-sts'), ROUTE, legacyFor(mixed), options);
    expect(twice?.status).toBe(400);
    expect(twice?.headers.get('www-authenticate')).toContain(`resource_metadata="${pathMetadata}"`);
  });

  it.each(['authorization', 'Authorization', 'AUTHORIZATION'])(
    'advertises the bearer header for the %s header',
    async header => {
      const r = createInternalServiceReceiver({
        receiver: 'notifications',
        audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
        routes: [ROUTE],
        authorizationHeader: header,
      });
      expect(await r.protectedResourceMetadata(env('legacy-and-sts'))?.json()).toMatchObject({
        bearer_methods_supported: ['header'],
      });
    }
  );

  it('omits the bearer methods for a custom header nothing standard carries', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      authorizationHeader: 'X-Internal-Token',
    });
    const metadata = await r.protectedResourceMetadata(env('legacy-and-sts'))?.json();
    expect(metadata).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      scopes_supported: [ROUTE.scope],
    });
    expect(metadata).not.toHaveProperty('bearer_methods_supported');
  });

  it('advertises an explicit scope list instead of the receiver defaults', async () => {
    const r = receiver();
    expect(
      await r
        .stsProtectedResourceMetadata(env('sts-only'), { scopes: ['custom:only.scope'] })
        ?.json()
    ).toMatchObject({ scopes_supported: ['custom:only.scope'] });
    expect(
      await r
        .protectedResourceMetadata(env('sts-only'), { scopes: ['a:first', 'a:second'] })
        ?.json()
    ).toMatchObject({ scopes_supported: ['a:first', 'a:second'] });
    // Without the option the receiver's own list still answers.
    expect(await r.stsProtectedResourceMetadata(env('sts-only'))?.json()).toMatchObject({
      scopes_supported: [ROUTE.scope],
    });
  });

  it('advertises extra scopes beside the routes', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      extraScopes: ['webhook:execution.callback'],
    });
    expect(await r.protectedResourceMetadata(env('legacy-and-sts'))?.json()).toMatchObject({
      scopes_supported: [ROUTE.scope, 'webhook:execution.callback'],
    });
  });

  it('reads a fixed origin per environment and the deployment issuer', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      resourceOrigins: { staging: 'https://notifications.staging.test' },
    });
    const fixed = { ...env('legacy-and-sts'), STS_RESOURCE_ORIGIN: undefined };

    expect(await r.protectedResourceMetadata(fixed)?.json()).toEqual({
      resource: 'https://notifications.staging.test',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [ROUTE.scope],
    });
    const req = request({ authorization: `Bearer ${await token()}` });
    expect(await r.admit(req, fixed, ROUTE, legacyFor(req), options)).toBeNull();
  });

  it('refuses a fixed-origin receiver with no origin for its environment', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      resourceOrigins: { production: 'https://notifications.test' },
    });
    const staging = { ...env('sts-only'), STS_RESOURCE_ORIGIN: undefined };

    expect(r.protectedResourceMetadata(staging)).toBeNull();
    const req = request({ authorization: 'Bearer not-a-jwt' });
    expect((await r.admit(req, staging, ROUTE, legacyFor(req), options))?.status).toBe(500);
  });

  it('names the local origin for the loopback issuer a local run serves', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      resourceOrigins: { staging: 'https://notifications.staging.test' },
      localOrigin: 'http://localhost:8804',
    });
    const local = {
      ...env('legacy-and-sts'),
      STS_RESOURCE_ORIGIN: undefined,
      STS_ISSUER: LOCAL_STS_ISSUER,
    };
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      return url === `${LOCAL_STS_ISSUER}/.well-known/jwks.json`
        ? Response.json(jwks)
        : new Response(null, { status: 404 });
    });

    expect(await r.protectedResourceMetadata(local)?.json()).toMatchObject({
      resource: 'http://localhost:8804',
      authorization_servers: [LOCAL_STS_ISSUER],
    });
    const req = request({ authorization: `Bearer ${await token({ iss: LOCAL_STS_ISSUER })}` });
    expect(await r.admit(req, local, ROUTE, legacyFor(req), options)).toBeNull();
  });

  it('pins a production receiver to STS whatever the selector says', async () => {
    const r = createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [ROUTE],
      production: receiverEnv => receiverEnv.WORKER_ENV === 'production',
    });
    const production = { ...env('legacy-only'), WORKER_ENV: 'production' };
    const legacy = request({ [ROUTE.legacyHeader]: SECRET });

    expect((await r.admit(legacy, production, ROUTE, legacyFor(legacy), options))?.status).toBe(
      401
    );
    expect(await r.protectedResourceMetadata(production)?.json()).toMatchObject({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
    });

    // A non-production deployment keeps its selector.
    const local = { ...env('legacy-only'), WORKER_ENV: 'development' };
    const localLegacy = request({ [ROUTE.legacyHeader]: SECRET });
    expect(await r.admit(localLegacy, local, ROUTE, legacyFor(localLegacy), options)).toBeNull();

    // An explicit disable still refuses every request in production.
    const disabled = { ...env('disabled'), WORKER_ENV: 'production' };
    const refused = request({ [ROUTE.legacyHeader]: SECRET });
    expect(await r.admit(refused, disabled, ROUTE, legacyFor(refused), options)).toMatchObject({
      status: 401,
    });
  });

  describe('routes without a legacy header', () => {
    const stsOnlyRoute: InternalRouteContract = {
      label: 'sts_only',
      scope: ROUTE.scope,
      workloads: ['web'],
    };

    it('admit() throws instead of guessing a legacy header', async () => {
      const r = createInternalServiceReceiver({
        receiver: 'notifications',
        audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
        routes: [stsOnlyRoute],
      });
      const req = request({ authorization: `Bearer ${await token()}` });
      await expect(r.admit(req, env(), stsOnlyRoute, legacyFor(req), options)).rejects.toThrow(
        /legacyHeader/
      );
    });

    it('admitSts() admits a scoped token with no legacy header configured', async () => {
      const r = createInternalServiceReceiver({
        receiver: 'notifications',
        audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
        routes: [stsOnlyRoute],
      });
      const req = request({ authorization: `Bearer ${await token()}` });
      expect(await r.admitSts(req, env(), stsOnlyRoute, options)).toBeNull();
    });
  });
});
