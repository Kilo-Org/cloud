import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import type { AppEnv } from '../types';
import { authMiddleware, internalApiMiddleware } from './middleware';
import { KILO_TOKEN_VERSION, KILOCLAW_AUTH_COOKIE } from '../config';
import { KILOCLAW_AUDIENCE } from '@kilocode/worker-utils';
import { findActiveDeviceSession } from '@kilocode/worker-utils/device-session-auth';
import type * as DeviceSessionAuth from '@kilocode/worker-utils/device-session-auth';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import { findPepperByUserId, getWorkerDb } from '../db';

let downstreamExecutions = 0;

vi.mock('@kilocode/worker-utils/device-session-auth', async importOriginal => ({
  ...(await importOriginal<typeof DeviceSessionAuth>()),
  findActiveDeviceSession: vi.fn(),
}));

vi.mock('../db', () => ({
  getWorkerDb: vi.fn(() => ({})),
  findPepperByUserId: vi.fn(async (_db: unknown, userId: string) => ({
    id: userId,
    api_token_pepper: userId === 'pepperless_user' ? null : `pepper_for_${userId}`,
    blocked_reason: userId === 'blocked_user' ? 'abuse' : null,
  })),
}));

const TEST_SECRET = 'test-nextauth-secret';

/** Sign a test token with a pepper that matches the mock DB */
async function signToken(payload: Record<string, unknown>, secret?: string) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret ?? TEST_SECRET));
}

/** Helper: pepper value the mock DB returns for a given userId */
function pepperFor(userId: string) {
  return `pepper_for_${userId}`;
}

function createTestApp() {
  const app = new Hono<AppEnv>();

  // Auth-protected route
  app.use('/protected/*', authMiddleware);
  app.get('/protected/whoami', c => {
    downstreamExecutions += 1;
    return c.json({ userId: c.get('userId'), authToken: c.get('authToken') });
  });

  // Internal API route
  app.use('/internal/*', internalApiMiddleware);
  app.get('/internal/status', c => {
    downstreamExecutions += 1;
    return c.json({ ok: true });
  });

  return app;
}

async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  return res.json();
}

/** Env bindings with HYPERDRIVE configured (required for pepper validation) */
const ENV_WITH_HYPERDRIVE = {
  NEXTAUTH_SECRET: TEST_SECRET,
  HYPERDRIVE: { connectionString: 'postgresql://fake' },
} as never;

describe('authMiddleware', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    downstreamExecutions = 0;
    app = createTestApp();
  });

  it('rejects when no NEXTAUTH_SECRET is configured', async () => {
    const res = await app.request('/protected/whoami', {}, {} as never);
    expect(res.status).toBe(500);
    const body = await jsonBody(res);
    expect(body.error).toContain('configuration');
  });

  it('rejects when HYPERDRIVE is not configured', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: 'some_pepper',
      version: KILO_TOKEN_VERSION,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      { NEXTAUTH_SECRET: TEST_SECRET } as never
    );
    expect(res.status).toBe(500);
    const body = await jsonBody(res);
    expect(body.error).toContain('configuration');
  });

  it('rejects when no token is provided', async () => {
    const res = await app.request('/protected/whoami', {}, ENV_WITH_HYPERDRIVE);
    expect(res.status).toBe(401);
    const body = await jsonBody(res);
    expect(body.error).toContain('Authentication required');
  });

  it.each([
    { bundled: TEST_SECRET, plain: undefined },
    { bundled: TEST_SECRET, plain: 'outdated' },
    { bundled: undefined, plain: TEST_SECRET },
  ])('prefers STS unless the bundle omits the key %#', async ({ bundled, plain }) => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
    });
    const getBundle = vi.fn(async () => ({
      status: 'ok',
      workload: 'kiloclaw',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: new Date().toISOString(),
      secrets: bundled ? { NEXTAUTH_SECRET: { value: bundled, version: 1 } } : {},
      missing: [],
    }));
    const response = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        NEXTAUTH_SECRET: plain,
        STS: { getBundle },
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-kiloclaw-test-broker-key',
        HYPERDRIVE: { connectionString: 'postgresql://fake' },
      }
    );
    expect(response.status).toBe(200);
    expect(getBundle).toHaveBeenCalledOnce();
  });

  it('retries an STS outage instead of accepting a bearer signed by the plain key', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
    });
    const getBundle = vi.fn(async () => ({
      status: 'unavailable',
      reason: 'manager_unreachable_no_copy',
      retryAfterSeconds: 30,
    }));
    const response = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        NEXTAUTH_SECRET: TEST_SECRET,
        STS: { getBundle },
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-kiloclaw-test-broker-key',
        HYPERDRIVE: { connectionString: 'postgresql://fake' },
      }
    );
    expect(getBundle).toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(downstreamExecutions).toBe(0);
  });

  it('authenticates via Bearer header', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.userId).toBe('user_123');
    expect(body.authToken).toBe(token);
  });

  it('authenticates via cookie fallback', async () => {
    const token = await signToken({
      kiloUserId: 'user_cookie',
      apiTokenPepper: pepperFor('user_cookie'),
      version: KILO_TOKEN_VERSION,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Cookie: `${KILOCLAW_AUTH_COOKIE}=${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.userId).toBe('user_cookie');
  });

  it('refuses a legacy Session Ingest assertion for an account without a pepper', async () => {
    const token = await signToken({ kiloUserId: 'pepperless_user', version: KILO_TOKEN_VERSION });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );

    expect(res.status).toBe(401);
    expect(await jsonBody(res)).toEqual({ error: 'Token revoked' });
  });

  it.each([
    { tokenPepper: 'absent', storedPepper: null, expectedStatus: 401 },
    { tokenPepper: null, storedPepper: null, expectedStatus: 200 },
    { tokenPepper: 'absent', storedPepper: 'rotated_pepper', expectedStatus: 401 },
    { tokenPepper: null, storedPepper: 'rotated_pepper', expectedStatus: 401 },
  ])(
    'validates $tokenPepper token pepper against $storedPepper stored pepper',
    async ({ tokenPepper, storedPepper, expectedStatus }) => {
      const token = await signToken({
        kiloUserId: 'pepperless_user',
        ...(tokenPepper === null ? { apiTokenPepper: null } : {}),
        version: KILO_TOKEN_VERSION,
        aud: KILOCLAW_AUDIENCE,
      });
      const lookup = vi.mocked(findPepperByUserId);
      lookup.mockResolvedValueOnce({
        id: 'pepperless_user',
        api_token_pepper: storedPepper,
        blocked_reason: null,
      });

      const res = await app.request(
        '/protected/whoami',
        { headers: { Authorization: `Bearer ${token}` } },
        ENV_WITH_HYPERDRIVE
      );

      expect(res.status).toBe(expectedStatus);
      expect(lookup).toHaveBeenCalledOnce();
      if (expectedStatus === 200) {
        expect(await jsonBody(res)).toEqual({ userId: 'pepperless_user', authToken: token });
      } else {
        expect(await jsonBody(res)).toEqual({ error: 'Token revoked' });
      }
    }
  );

  it('authenticates correct-audience Bearer and cookie tokens', async () => {
    for (const headers of [
      { Authorization: 'Bearer TOKEN' },
      { Cookie: `${KILOCLAW_AUTH_COOKIE}=TOKEN` },
    ]) {
      const token = await signToken({
        kiloUserId: 'user_123',
        apiTokenPepper: pepperFor('user_123'),
        version: KILO_TOKEN_VERSION,
        aud: KILOCLAW_AUDIENCE,
      });
      const resolvedHeaders = Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, value.replace('TOKEN', token)])
      );

      const res = await app.request(
        '/protected/whoami',
        { headers: resolvedHeaders },
        ENV_WITH_HYPERDRIVE
      );
      expect(res.status).toBe(200);
      expect(await jsonBody(res)).toEqual({ userId: 'user_123', authToken: token });
    }
  });

  it('rejects wrong-audience Bearer and cookie tokens before database lookup', async () => {
    const lookup = vi.mocked(findPepperByUserId);
    const workerDb = vi.mocked(getWorkerDb);
    for (const headers of [
      { Authorization: 'Bearer TOKEN' },
      { Cookie: `${KILOCLAW_AUTH_COOKIE}=TOKEN` },
    ]) {
      const token = await signToken({
        kiloUserId: 'user_123',
        apiTokenPepper: pepperFor('user_123'),
        version: KILO_TOKEN_VERSION,
        aud: 'another-resource',
      });
      const resolvedHeaders = Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, value.replace('TOKEN', token)])
      );
      lookup.mockClear();

      const res = await app.request(
        '/protected/whoami',
        { headers: resolvedHeaders },
        ENV_WITH_HYPERDRIVE
      );
      expect(res.status).toBe(401);
      expect(lookup).not.toHaveBeenCalled();
      expect(workerDb).not.toHaveBeenCalled();
      expect(downstreamExecutions).toBe(0);
    }
  });

  it('prefers Bearer header over cookie', async () => {
    const bearerToken = await signToken({
      kiloUserId: 'user_bearer',
      apiTokenPepper: pepperFor('user_bearer'),
      version: KILO_TOKEN_VERSION,
    });
    const cookieToken = await signToken({
      kiloUserId: 'user_cookie',
      apiTokenPepper: pepperFor('user_cookie'),
      version: KILO_TOKEN_VERSION,
    });

    const res = await app.request(
      '/protected/whoami',
      {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Cookie: `${KILOCLAW_AUTH_COOKIE}=${cookieToken}`,
        },
      },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.userId).toBe('user_bearer');
  });

  it('does not fall back to a valid cookie when the Bearer token has the wrong audience', async () => {
    const bearerToken = await signToken({
      kiloUserId: 'user_bearer',
      apiTokenPepper: pepperFor('user_bearer'),
      version: KILO_TOKEN_VERSION,
      aud: 'another-resource',
    });
    const cookieToken = await signToken({
      kiloUserId: 'user_cookie',
      apiTokenPepper: pepperFor('user_cookie'),
      version: KILO_TOKEN_VERSION,
      aud: KILOCLAW_AUDIENCE,
    });

    const res = await app.request(
      '/protected/whoami',
      {
        headers: {
          Authorization: `Bearer ${bearerToken}`,
          Cookie: `${KILOCLAW_AUTH_COOKIE}=${cookieToken}`,
        },
      },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
    expect(vi.mocked(findPepperByUserId)).not.toHaveBeenCalled();
    expect(vi.mocked(getWorkerDb)).not.toHaveBeenCalled();
    expect(downstreamExecutions).toBe(0);
  });

  it('rejects a correct-audience token with a stale pepper', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: 'stale_pepper',
      version: KILO_TOKEN_VERSION,
      aud: KILOCLAW_AUDIENCE,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
    expect((await jsonBody(res)).error).toContain('revoked');
  });

  it('rejects when pepper does not match', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: 'wrong_pepper',
      version: KILO_TOKEN_VERSION,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
    const body = await jsonBody(res);
    expect(body.error).toContain('revoked');
  });

  it('rejects invalid token', async () => {
    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: 'Bearer not-a-jwt' } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
  });

  it('rejects token with wrong version', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION - 1,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
  });

  it('validates env match when WORKER_ENV is set', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
      env: 'production',
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      {
        NEXTAUTH_SECRET: TEST_SECRET,
        HYPERDRIVE: { connectionString: 'postgresql://fake' },
        WORKER_ENV: 'development',
      } as never
    );
    expect(res.status).toBe(401);
    const body = await jsonBody(res);
    expect(body.error).toBe('Authentication failed');
  });
});

describe('blocked users', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    downstreamExecutions = 0;
    app = createTestApp();
  });

  it('rejects a matching-pepper token when blocked_reason is set', async () => {
    const token = await signToken({
      kiloUserId: 'blocked_user',
      apiTokenPepper: pepperFor('blocked_user'),
      version: KILO_TOKEN_VERSION,
      aud: KILOCLAW_AUDIENCE,
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(401);
  });
});

describe('C15 deviceSessionId compatibility', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findActiveDeviceSession).mockResolvedValue(true);
    downstreamExecutions = 0;
    app = createTestApp();
  });

  it('accepts a Bearer token carrying deviceSessionId claim', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
      deviceSessionId: '11111111-1111-4111-8111-111111111111',
    });

    const res = await app.request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.userId).toBe('user_123');
    expect(body.authToken).toBe(token);
  });
});

describe('internalApiMiddleware', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    downstreamExecutions = 0;
    app = createTestApp();
  });

  it('rejects unmapped routes without credentials', async () => {
    const res = await app.request('/internal/status', {}, {
      WORKER_ENV: 'development',
    } as never);
    expect(res.status).toBe(401);
  });

  it.each([
    {},
    { WORKER_ENV: 'development' },
    { WORKER_ENV: 'staging' },
    { WORKER_ENV: 'production' },
  ])('refuses x-internal-api-key on unmapped routes in every environment (%o)', async workerEnv => {
    const res = await app.request(
      '/internal/status',
      { headers: { 'x-internal-api-key': 'claw-secret' } },
      { ...workerEnv, INTERNAL_API_SECRET: 'claw-secret' } as never
    );
    expect(res.status).toBe(401);
    expect(downstreamExecutions).toBe(0);
  });
});

describe('authMiddleware device context', () => {
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.mocked(findActiveDeviceSession).mockReset();
    downstreamExecutions = 0;
  });

  it.each(['bearer', 'cookie'])(
    'checks signed device claims from %s authentication',
    async source => {
      const app = createTestApp();
      const token = await signToken({
        kiloUserId: 'user_123',
        apiTokenPepper: pepperFor('user_123'),
        version: KILO_TOKEN_VERSION,
        deviceSessionId,
      });
      const headers = new Headers();
      if (source === 'bearer') {
        headers.set('Authorization', `Bearer ${token}`);
      } else {
        headers.set('Cookie', `${KILOCLAW_AUTH_COOKIE}=${token}`);
      }
      vi.mocked(findActiveDeviceSession).mockResolvedValue(true);
      expect(
        (await app.request('/protected/whoami', { headers }, ENV_WITH_HYPERDRIVE)).status
      ).toBe(200);
      expect(findActiveDeviceSession).toHaveBeenCalledWith(
        'postgresql://fake',
        deviceSessionId,
        'user_123'
      );
      vi.mocked(findActiveDeviceSession).mockResolvedValue(false);
      expect(
        (await app.request('/protected/whoami', { headers }, ENV_WITH_HYPERDRIVE)).status
      ).toBe(401);
      expect(downstreamExecutions).toBe(1);
    }
  );

  it('returns a retryable response for a device lookup failure', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
      deviceSessionId,
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(findActiveDeviceSession).mockRejectedValue(new Error('Query read timeout'));
      const response = await createTestApp().request(
        '/protected/whoami',
        { headers: { Authorization: `Bearer ${token}` } },
        ENV_WITH_HYPERDRIVE
      );
      expect(response.status).toBe(503);
      expect(downstreamExecutions).toBe(0);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'kiloclaw',
          stage: 'legacy_auth',
        })
      );
    } finally {
      log.mockRestore();
    }
  });

  it('rejects malformed device claims before querying', async () => {
    const token = await signToken({
      kiloUserId: 'user_123',
      apiTokenPepper: pepperFor('user_123'),
      version: KILO_TOKEN_VERSION,
      deviceSessionId: 'malformed',
    });
    const response = await createTestApp().request(
      '/protected/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      ENV_WITH_HYPERDRIVE
    );
    expect(response.status).toBe(401);
    expect(findActiveDeviceSession).not.toHaveBeenCalled();
    expect(downstreamExecutions).toBe(0);
  });

  it('observes verified legacy user bearers and emits nothing for invalid bearers', async () => {
    const app = createTestApp();
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const observed = () =>
      info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
    try {
      const invalid = await signToken(
        {
          kiloUserId: 'user_123',
          apiTokenPepper: pepperFor('user_123'),
          version: KILO_TOKEN_VERSION,
        },
        'wrong-secret'
      );
      expect(
        (
          await app.request(
            '/protected/whoami',
            { headers: { Authorization: `Bearer ${invalid}` } },
            ENV_WITH_HYPERDRIVE
          )
        ).status
      ).toBe(401);
      expect(observed()).toEqual([]);

      const valid = await signToken({
        kiloUserId: 'user_123',
        apiTokenPepper: pepperFor('user_123'),
        version: KILO_TOKEN_VERSION,
      });
      expect(
        (
          await app.request(
            '/protected/whoami',
            { headers: { Authorization: `Bearer ${valid}` } },
            ENV_WITH_HYPERDRIVE
          )
        ).status
      ).toBe(200);
      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'kiloclaw',
          route: 'user',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });
});
