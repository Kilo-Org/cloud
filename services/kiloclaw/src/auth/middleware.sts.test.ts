import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { Hono } from 'hono';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AppEnv } from '../types';
import { internalApiMiddleware } from './middleware';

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

async function stsToken(workload: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    exp: now + 300,
    aud: 'kiloclaw',
    sub: `service:${workload}`,
    client_id: workload,
    iat: now,
    jti: crypto.randomUUID(),
    scope: SCOPE,
    req: workload,
    env: 'production',
  })
    .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
    .sign(privateKey);
}

function testApp() {
  const app = new Hono<AppEnv>();
  app.use('/api/platform/*', internalApiMiddleware);
  app.get('/api/platform/status', c => c.json({ ok: true }));
  return app;
}

/** A fresh resource origin per call, so the receiver builds a verifier with no cached key set. */
function env() {
  originSeq += 1;
  return {
    INTERNAL_API_SECRET: SECRET,
    INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: `https://claw-${originSeq}.test`,
  } as never;
}

const ctx = { waitUntil: vi.fn() } as never;

describe('internalApiMiddleware dual-accept (expand phase)', () => {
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

  it('still admits the legacy shared secret alone', async () => {
    const res = await testApp().request(
      '/api/platform/status?userId=u1',
      { headers: { 'x-internal-api-key': SECRET } },
      env(),
      ctx
    );
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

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
