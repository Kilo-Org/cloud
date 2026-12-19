import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AppEnv } from '../types';
import { internalApiMiddleware, kiloclawServiceReceiver } from './middleware';

const GATEWAY_TOKEN_SCOPE = 'kiloclaw:platform.gateway-token.read';
const GMAIL_HISTORY_SCOPE = 'kiloclaw:platform.gmail-history.write';

vi.mock('@kilocode/worker-utils/device-session-auth', () => ({
  findActiveDeviceSession: vi.fn(),
}));

vi.mock('../db', () => ({
  getWorkerDb: vi.fn(() => ({})),
  findPepperByUserId: vi.fn(async () => null),
}));

const ISSUER = STS_ISSUERS.production;
const SECRET = 'legacy-internal-secret';
const SCOPE = 'kiloclaw:platform.status.read';
const WEB_SCOPE = 'kiloclaw:platform.web.call';
const LIFECYCLE_SCOPE = 'kiloclaw:platform.lifecycle.write';
const BACKFILL_SCOPE = 'kiloclaw:kms.backfill';

let privateKey: CryptoKey;
let kid: string;
let jwks: { keys: Record<string, unknown>[] };
let fetchMock: Mock;
let originSeq = 0;

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { extractable: true });
  privateKey = pair.privateKey;
  const exported = await exportJWK(pair.publicKey);
  kid = await calculateJwkThumbprint(exported);
  jwks = { keys: [{ ...exported, kid, alg: 'EdDSA', use: 'sig' }] };
});

beforeEach(() => {
  resetInternalAuthObservation();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    return url === `${ISSUER}/.well-known/jwks.json`
      ? Response.json(jwks)
      : new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stsToken(workload: string, scope: string = SCOPE): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    exp: now + 300,
    aud: 'kiloclaw',
    sub: `service:${workload}`,
    client_id: workload,
    iat: now,
    jti: crypto.randomUUID(),
    scope,
    req: workload,
    env: 'production',
  })
    .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
    .sign(privateKey);
}

function testApp() {
  const app = new Hono<AppEnv>();
  app.get(
    kiloclawServiceReceiver.metadataPath,
    c => kiloclawServiceReceiver.protectedResourceMetadata(c.env) ?? c.notFound()
  );
  app.use('/api/platform/*', internalApiMiddleware);
  app.all('/api/platform/*', c => c.json({ ok: true }));
  return app;
}

/** A fresh resource origin per call, so the receiver builds a verifier with no cached key set. */
function env(overrides: Record<string, string> = {}) {
  originSeq += 1;
  return {
    INTERNAL_API_SECRET: SECRET,
    WORKER_ENV: 'production',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: `https://claw-${originSeq}.test`,
    ...overrides,
  } as never;
}

const ctx = { waitUntil: vi.fn() } as never;

describe('internalApiMiddleware STS admission', () => {
  it.each([
    ['GET', '/status?userId=u1'],
    ['POST', '/start'],
    ['POST', '/start-async'],
    ['POST', '/stop'],
    ['POST', '/destroy'],
    ['GET', '/versions/latest?provider=fly'],
    ['POST', '/files/export-openclaw-workspace'],
    ['POST', '/users/user%40example.test/kiloclaw-early-access'],
    ['GET', '/morning-briefing/read/yesterday'],
    ['PATCH', '/agents/agent%20one'],
    ['PUT', '/agents/agent%20one/bindings'],
    ['DELETE', '/google-oauth-connection'],
  ])('admits Web on %s %s', async (method, path) => {
    const res = await testApp().request(
      `/api/platform${path}`,
      { method, headers: { authorization: `Bearer ${await stsToken('web', WEB_SCOPE)}` } },
      env(),
      ctx
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it.each([
    ['GET', '/gateway-token', 403],
    ['POST', '/gmail-history-id', 403],
    ['GET', '/gmail-oidc-email', 403],
    ['POST', '/inbound-email', 403],
    ['PUT', '/status', 401],
    ['POST', '/agents/agent-one/bindings', 401],
    ['PUT', '/agents/agent-one/other/bindings', 401],
    ['GET', '/morning-briefing/read/tomorrow', 401],
  ])('refuses Web on %s %s', async (method, path, status) => {
    const res = await testApp().request(
      `/api/platform${path}`,
      { method, headers: { authorization: `Bearer ${await stsToken('web', WEB_SCOPE)}` } },
      env(),
      ctx
    );
    expect(res.status).toBe(status);
  });

  it.each([
    ['GET', '/status', 'web', SCOPE, 403],
    ['GET', '/status', 'cloudflare-gmail-push', WEB_SCOPE, 403],
    ['POST', '/start', 'web', LIFECYCLE_SCOPE, 403],
    ['POST', '/start', 'kiloclaw-billing', WEB_SCOPE, 403],
    ['POST', '/start', 'kiloclaw-billing', LIFECYCLE_SCOPE, 200],
    ['GET', '/versions', 'web', SCOPE, 403],
    ['GET', '/versions', 'cloudflare-gmail-push', WEB_SCOPE, 403],
    ['POST', '/operator/kms-backfill', 'web', BACKFILL_SCOPE, 200],
    ['POST', '/operator/kms-backfill', 'web', WEB_SCOPE, 403],
    ['POST', '/operator/kms-backfill', 'kiloclaw-billing', BACKFILL_SCOPE, 403],
    ['POST', '/operator/kms-backfill', 'cloudflare-gmail-push', BACKFILL_SCOPE, 403],
    ['GET', '/versions', 'web', BACKFILL_SCOPE, 403],
    ['PATCH', '/secrets', 'web', BACKFILL_SCOPE, 403],
  ])(
    'checks the exact workload/scoped pair on %s %s (%s, %s)',
    async (method, path, workload, scope, status) => {
      const res = await testApp().request(
        `/api/platform${path}`,
        { method, headers: { authorization: `Bearer ${await stsToken(workload, scope)}` } },
        env(),
        ctx
      );
      expect(res.status).toBe(status);
    }
  );

  it('admits a scoped STS token from an allowed workload', async () => {
    const res = await testApp().request(
      '/api/platform/status?userId=u1',
      { headers: { authorization: `Bearer ${await stsToken('cloudflare-gmail-push')}` } },
      env(),
      ctx
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it.each([
    ['a mapped', '/api/platform/status?userId=u1'],
    ['an unmapped', '/api/platform/not-a-mapped-route'],
  ])('refuses the legacy shared secret on %s route in production', async (_kind, path) => {
    const res = await testApp().request(
      path,
      { headers: { 'x-internal-api-key': SECRET } },
      env({ INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts' }),
      ctx
    );
    expect(res.status).toBe(401);
  });

  it.each(['legacy-only', 'legacy-and-sts'])(
    'admits the legacy shared secret outside production (%s)',
    async mode => {
      const res = await testApp().request(
        '/api/platform/status?userId=u1',
        { headers: { 'x-internal-api-key': SECRET } },
        env({ WORKER_ENV: 'development', INTERNAL_CREDENTIAL_ACCEPT: mode }),
        ctx
      );
      expect(res.status).toBe(200);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('refuses a scoped token from the wrong workload with 403', async () => {
    const res = await testApp().request(
      '/api/platform/status?userId=u1',
      { headers: { authorization: `Bearer ${await stsToken('kiloclaw-inbound-email')}` } },
      env(),
      ctx
    );
    expect(res.status).toBe(403);
  });

  it('refuses a request with neither credential with 401', async () => {
    const res = await testApp().request('/api/platform/status?userId=u1', {}, env(), ctx);
    expect(res.status).toBe(401);
  });

  it('refuses a kiloclaw-billing token on gateway-token with 403, even carrying the gateway scope', async () => {
    const res = await testApp().request(
      '/api/platform/gateway-token?userId=u1',
      {
        headers: {
          authorization: `Bearer ${await stsToken('kiloclaw-billing', GATEWAY_TOKEN_SCOPE)}`,
        },
      },
      env(),
      ctx
    );
    expect(res.status).toBe(403);
  });

  it('refuses a kiloclaw-billing token on gmail-history-id with 403, even carrying the gmail-history scope', async () => {
    const res = await testApp().request(
      '/api/platform/gmail-history-id',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await stsToken('kiloclaw-billing', GMAIL_HISTORY_SCOPE)}`,
        },
      },
      env(),
      ctx
    );
    expect(res.status).toBe(403);
  });

  it('refuses a kiloclaw-billing status token on gateway-token and gmail-history-id with 403', async () => {
    const app = testApp();
    const gatewayRes = await app.request(
      '/api/platform/gateway-token?userId=u1',
      { headers: { authorization: `Bearer ${await stsToken('kiloclaw-billing')}` } },
      env(),
      ctx
    );
    expect(gatewayRes.status).toBe(403);
    const historyRes = await app.request(
      '/api/platform/gmail-history-id',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${await stsToken('kiloclaw-billing')}` },
      },
      env(),
      ctx
    );
    expect(historyRes.status).toBe(403);
  });

  it('admits a cloudflare-gmail-push token on gateway-token and gmail-history-id', async () => {
    const app = testApp();
    const gatewayRes = await app.request(
      '/api/platform/gateway-token?userId=u1',
      {
        headers: {
          authorization: `Bearer ${await stsToken('cloudflare-gmail-push', GATEWAY_TOKEN_SCOPE)}`,
        },
      },
      env(),
      ctx
    );
    expect(gatewayRes.status).toBe(200);
    const historyRes = await app.request(
      '/api/platform/gmail-history-id',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await stsToken('cloudflare-gmail-push', GMAIL_HISTORY_SCOPE)}`,
        },
      },
      env(),
      ctx
    );
    expect(historyRes.status).toBe(200);
  });

  it('serves the RFC 9728 metadata URL advertised in a 401 challenge', async () => {
    const app = testApp();
    const requestEnv = env();
    const challenge = await app.request(
      '/api/platform/status?userId=u1',
      { headers: { authorization: 'Bearer not-a-token' } },
      requestEnv,
      ctx
    );
    expect(challenge.status).toBe(401);
    const wwwAuthenticate = challenge.headers.get('www-authenticate') ?? '';
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(wwwAuthenticate)?.[1];
    expect(metadataUrl).toBeTruthy();
    const metadataPath = new URL(metadataUrl as string).pathname;
    expect(metadataPath).toBe(kiloclawServiceReceiver.metadataPath);
    const res = await app.request(metadataPath, {}, requestEnv, ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(body.resource).toBe(`${new URL(metadataUrl as string).origin}/api/platform`);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.scopes_supported).toContain(GATEWAY_TOKEN_SCOPE);
    expect(body.scopes_supported).toContain(GMAIL_HISTORY_SCOPE);
    expect(body.scopes_supported).toContain(SCOPE);
    expect(body.scopes_supported).toContain(WEB_SCOPE);
    expect(body.scopes_supported).toContain(BACKFILL_SCOPE);
  });

  it.each([
    ['production', {}],
    ['production with a stale legacy selector', { INTERNAL_CREDENTIAL_ACCEPT: 'legacy-only' }],
  ])(
    'refuses the legacy shared secret on the KMS backfill route in %s',
    async (_kind, overrides) => {
      const res = await testApp().request(
        '/api/platform/operator/kms-backfill',
        { method: 'POST', headers: { 'x-internal-api-key': SECRET } },
        env(overrides),
        ctx
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  );

  it('answers 503 while the STS key set is unavailable', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 503 }));
    const res = await testApp().request(
      '/api/platform/status?userId=u1',
      { headers: { authorization: `Bearer ${await stsToken('cloudflare-gmail-push')}` } },
      env(),
      ctx
    );
    expect(res.status).toBe(503);
  });
});
