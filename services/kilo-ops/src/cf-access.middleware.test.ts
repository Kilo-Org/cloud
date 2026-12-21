import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JWTVerifyResult, ResolvedKey } from 'jose';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(),
}));

import * as jose from 'jose';
import { withCloudflareAccess } from './cf-access.middleware';
import type { KiloOpsEnv } from './worker';

const mockJwtVerify = vi.mocked(jose.jwtVerify);
const VALID_AUD = 'a'.repeat(64);

function createApp() {
  const app = new Hono<KiloOpsEnv>();
  app.use('*', withCloudflareAccess({ team: 'kilo-test', audience: VALID_AUD }));
  app.get('/ok', c => c.json({ identity: c.get('userIdentity') }));
  return app;
}

describe('withCloudflareAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pins algorithms to RS256 when verifying CF Access assertions', async () => {
    mockJwtVerify.mockResolvedValue({
      payload: { email: 'ops@kilo.ai' },
      protectedHeader: { alg: 'RS256' },
      key: {} as CryptoKey,
    } as JWTVerifyResult<unknown> & ResolvedKey);

    const app = createApp();
    const res = await app.request('/ok', {
      headers: { 'Cf-Access-Jwt-Assertion': 'valid.jwt.token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ identity: 'ops@kilo.ai' });
    expect(mockJwtVerify).toHaveBeenCalledWith(
      'valid.jwt.token',
      expect.any(Function),
      expect.objectContaining({
        issuer: 'https://kilo-test.cloudflareaccess.com',
        audience: VALID_AUD,
        algorithms: ['RS256'],
      })
    );
  });

  it('rejects tokens when jwtVerify refuses a disallowed algorithm', async () => {
    mockJwtVerify.mockRejectedValue(
      new Error('"alg" (Algorithm) Header Parameter value not allowed')
    );

    const app = createApp();
    const res = await app.request('/ok', {
      headers: { 'Cf-Access-Jwt-Assertion': 'hs256.forged.token' },
    });

    expect(res.status).toBe(401);
  });
});
