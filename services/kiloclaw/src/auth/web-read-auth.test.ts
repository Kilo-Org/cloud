import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  JWKS_PATH,
  STS_ISSUERS,
  STS_KILOCLAW_INSTANCE_STATUS_READ,
  STS_KILOCLAW_OPENCLAW_EXPORT_READ,
} from '@kilocode/sts-contracts';
import type { AppEnv } from '../types';
import { platformApiAuthorization } from './web-read-auth';

vi.mock('../db', () => ({ getWorkerDb: vi.fn(), findPepperByUserId: vi.fn() }));

const origin = 'https://claw.kiloclaw.ai';
const app = new Hono<AppEnv>();
app.use('/api/platform/*', platformApiAuthorization);
app.all('/api/platform/*', c => c.body(null, 204));
const legacyKey = 'fixture-legacy';
const fixtureKeyId = 'claw-read-test';
const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });

beforeAll(async () => {
  const key = { ...(await exportJWK(pair.publicKey)), kid: fixtureKeyId, alg: 'EdDSA' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      await Promise.resolve();
      const url = input instanceof Request ? input.url : String(input);
      if (url !== `${STS_ISSUERS.production}${JWKS_PATH}`) throw new Error('Unexpected fixture URL');
      return Response.json({ keys: [key] });
    })
  );
});

afterAll(() => vi.unstubAllGlobals());

async function bearer(scope: string, actor = 'web') {
  const token = await new SignJWT({ client_id: actor, req: actor, env: 'production', scope })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: fixtureKeyId })
    .setIssuer(STS_ISSUERS.production)
    .setSubject(`service:${actor}`)
    .setAudience('kiloclaw')
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(pair.privateKey);
  return { authorization: `Bearer ${token}` };
}

function call(method: string, route: string, headers: HeadersInit, mode?: string) {
  return app.request(
    `${origin}${route}`,
    { method, headers },
    {
      WORKER_ENV: 'production',
      INTERNAL_API_SECRET: legacyKey,
      KILOCLAW_WEB_READ_RECEIVER_AUTH: mode,
    } as AppEnv['Bindings']
  );
}

describe('scoped Web reads', () => {
  const status = '/api/platform/status';
  const exportPath = '/api/platform/files/export-openclaw-workspace';

  it('admits exact scope for status and export without widening other methods or targets', async () => {
    const statusAuth = await bearer(STS_KILOCLAW_INSTANCE_STATUS_READ.scope);
    const exportAuth = await bearer(STS_KILOCLAW_OPENCLAW_EXPORT_READ.scope);
    expect((await call('GET', status, statusAuth, 'sts')).status).toBe(204);
    expect((await call('POST', exportPath, exportAuth, 'sts')).status).toBe(204);
    expect((await call('GET', status, exportAuth, 'sts')).status).toBe(403);
    expect((await call('POST', exportPath, statusAuth, 'sts')).status).toBe(403);
    expect((await call('POST', '/api/platform/destroy', statusAuth, 'sts')).status).toBe(403);
  });

  it('keeps legacy default, but refuses legacy and non-Web actors in strict mode', async () => {
    const legacy = { 'x-internal-api-key': legacyKey };
    expect((await call('GET', status, legacy)).status).toBe(204);
    expect((await call('GET', status, legacy, 'dual')).status).toBe(204);
    expect((await call('GET', status, legacy, 'sts')).status).toBe(401);
    const other = await bearer(STS_KILOCLAW_INSTANCE_STATUS_READ.scope, 'kiloclaw-billing');
    expect((await call('GET', status, other, 'dual')).status).toBe(403);
    const valid = await bearer(STS_KILOCLAW_INSTANCE_STATUS_READ.scope);
    expect((await call('GET', status, { ...legacy, ...valid }, 'dual')).status).toBe(400);
  });
});
