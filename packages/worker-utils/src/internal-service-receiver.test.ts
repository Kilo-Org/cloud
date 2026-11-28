import {
  STS_ISSUERS,
  STS_NOTIFICATIONS_INTERNAL_CALL,
  STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH,
} from '@kilocode/sts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { observeInternalAuth, resetInternalAuthObservation } from './internal-auth-observation';
import {
  createInternalServiceReceiver,
  type InternalReceiverEnv,
  type InternalRouteContract,
} from './internal-service-receiver';

const ISSUER = STS_ISSUERS.staging;
const ORIGIN = 'https://notifications.test';
const SECRET = 'legacy-shared-secret-value';
const ROUTE: InternalRouteContract = {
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
});

describe('narrow grants', () => {
  const LOW_BALANCE = STS_NOTIFICATIONS_LOW_BALANCE_DISPATCH.scope;
  const NARROW_ROUTE: InternalRouteContract = {
    ...ROUTE,
    narrowGrants: [{ scope: LOW_BALANCE, workloads: ['ai-gateway'] }],
  };
  const gateway = { sub: 'service:ai-gateway', client_id: 'ai-gateway', req: 'ai-gateway' };

  function narrowReceiver() {
    return createInternalServiceReceiver({
      receiver: 'notifications',
      audience: STS_NOTIFICATIONS_INTERNAL_CALL.audience,
      routes: [NARROW_ROUTE],
    });
  }

  it('admits the narrow scope from its workload, names it, and counts it once on confirm', async () => {
    // Only `Date` is faked, so the minute can turn: a second count inside one minute is held in
    // its bucket and written only when a later minute flushes it.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      vi.setSystemTime(start);
      const req = request({
        authorization: `Bearer ${await token({ ...gateway, scope: LOW_BALANCE })}`,
      });
      const legacy = legacyFor(req);
      const sink = vi.fn();
      const admission = await narrowReceiver().admitCaller(
        req,
        env('sts-only'),
        NARROW_ROUTE,
        legacy,
        { ...options, sink }
      );
      expect(admission).toMatchObject({ kind: 'sts', scope: LOW_BALANCE, workload: 'ai-gateway' });
      expect(legacy).not.toHaveBeenCalled();
      // Not yet: the route has not checked its body.
      expect(stsLines()).toEqual([]);
      expect(sink).not.toHaveBeenCalled();

      if (admission.kind !== 'sts') throw new Error('not admitted');
      admission.confirm();
      admission.confirm();
      // The next minute's first observation flushes every bucket of the earlier one.
      vi.setSystemTime(start + 60_000);
      observeInternalAuth('flush-trigger', 'flush', 'sts', 'web');

      const gatewayLines = stsLines().filter(line => line.caller === 'ai-gateway');
      expect(gatewayLines).toEqual([
        expect.objectContaining({ route: 'dispatch', auth: 'sts', caller: 'ai-gateway' }),
      ]);
      expect(gatewayLines.reduce((total, line) => total + Number(line.count), 0)).toBe(1);
      expect(sink).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a narrow admission the route refuses writes no accepted line or data point', async () => {
    const req = request({
      authorization: `Bearer ${await token({ ...gateway, scope: LOW_BALANCE })}`,
    });
    const sink = vi.fn();
    const r = narrowReceiver();
    const admission = await r.admitCaller(req, env('sts-only'), NARROW_ROUTE, legacyFor(req), {
      ...options,
      sink,
    });
    expect(admission.kind).toBe('sts');
    expect(r.refuseGrant(env('sts-only'), NARROW_ROUTE, 'kind_not_allowed').status).toBe(403);

    expect(stsLines()).toEqual([]);
    expect(sink).not.toHaveBeenCalled();
  });

  it("admits the route's own scope from web as before: named and counted at once", async () => {
    const req = request({ authorization: `Bearer ${await token()}` });
    const admission = await narrowReceiver().admitCaller(
      req,
      env('legacy-and-sts'),
      NARROW_ROUTE,
      legacyFor(req),
      options
    );
    expect(admission).toMatchObject({ kind: 'sts', scope: ROUTE.scope, workload: 'web' });
    expect(stsLines()).toEqual([
      expect.objectContaining({ route: 'dispatch', auth: 'sts', caller: 'web', count: 1 }),
    ]);
  });

  it.each([
    ['the narrow scope from web', { scope: LOW_BALANCE }],
    ["the route's scope from ai-gateway", gateway],
    [
      'the narrow scope for another audience',
      { ...gateway, scope: LOW_BALANCE, aud: 'session-sync' },
    ],
    ['an unknown scope from ai-gateway', { ...gateway, scope: 'notifications:other.call' }],
  ])('refuses %s', async (_name, overrides) => {
    const req = request({ authorization: `Bearer ${await token(overrides)}` });
    const legacy = legacyFor(req);
    const admission = await narrowReceiver().admitCaller(
      req,
      env('sts-only'),
      NARROW_ROUTE,
      legacy,
      options
    );
    expect(admission.kind).toBe('refused');
    if (admission.kind !== 'refused') throw new Error('admitted');
    expect(admission.response.status).toBe(403);
    expect(legacy).not.toHaveBeenCalled();
    expect(stsLines()).toEqual([]);
  });

  it('admit never admits a narrow grant, so a route without admitCaller stays closed', async () => {
    const req = request({
      authorization: `Bearer ${await token({ ...gateway, scope: LOW_BALANCE })}`,
    });
    const refused = await narrowReceiver().admit(
      req,
      env('sts-only'),
      NARROW_ROUTE,
      legacyFor(req),
      options
    );
    expect(refused?.status).toBe(403);
    expect(stsLines()).toEqual([]);
  });

  it('a route without narrow grants refuses the narrow token, through either entry point', async () => {
    const bearer = await token({ ...gateway, scope: LOW_BALANCE });
    const req = request({ authorization: `Bearer ${bearer}` });
    expect(
      (await receiver().admit(req, env('sts-only'), ROUTE, legacyFor(req), options))?.status
    ).toBe(403);
    const admission = await receiver().admitCaller(
      req,
      env('sts-only'),
      ROUTE,
      legacyFor(req),
      options
    );
    expect(admission.kind).toBe('refused');
    expect(stsLines()).toEqual([]);
  });

  it('legacy-only takes no STS path, even for a narrow bearer', async () => {
    const bearer = await token({ ...gateway, scope: LOW_BALANCE });
    const req = request({ [ROUTE.legacyHeader]: SECRET, authorization: `Bearer ${bearer}` });
    const legacy = legacyFor(req);
    const admission = await narrowReceiver().admitCaller(
      req,
      env('legacy-only'),
      NARROW_ROUTE,
      legacy,
      options
    );
    expect(admission).toEqual({ kind: 'legacy' });
    expect(legacy).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();

    const bare = request({ authorization: `Bearer ${bearer}` });
    const refused = await narrowReceiver().admitCaller(
      bare,
      env(undefined),
      NARROW_ROUTE,
      legacyFor(bare),
      options
    );
    expect(refused.kind).toBe('refused');
    if (refused.kind !== 'refused') throw new Error('admitted');
    expect(refused.response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuseGrant answers 403 insufficient_scope naming the route's scope", async () => {
    const response = narrowReceiver().refuseGrant(
      env('sts-only'),
      NARROW_ROUTE,
      'kind_not_allowed'
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'insufficient_scope', scope: ROUTE.scope });
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", scope="${ROUTE.scope}", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`
    );
    expect(logs.some(line => line.includes('"reason":"kind_not_allowed"'))).toBe(true);
  });

  it('lists the narrow scope in the metadata', async () => {
    const response = narrowReceiver().protectedResourceMetadata(env('legacy-and-sts'));
    expect(await response?.json()).toMatchObject({ scopes_supported: [ROUTE.scope, LOW_BALANCE] });
  });
});
