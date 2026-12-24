import { hkdfSync } from 'node:crypto';
import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as CounterRedisModule from '@/tests/helpers/counter-redis.helper';
import { counterRedis } from '@/tests/helpers/counter-redis.helper';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () =>
    jest
      .requireActual<typeof CounterRedisModule>('@/tests/helpers/counter-redis.helper')
      .counterRedis.getClient(),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));

const originalFetch = global.fetch;
const originalEnv = process.env;

/** The Turnstile key derived from a NextAuth secret, computed here independently of the route. */
function turnstileKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, '', 'kilo:turnstile-jwt:v1', 32));
}

function createRequest(body?: string, forwardedFor: string | null = '1.2.3.4') {
  return new NextRequest('http://localhost:3000/api/auth/verify-turnstile', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/json',
      ...(forwardedFor === null ? {} : { 'x-forwarded-for': forwardedFor }),
    },
  });
}

function verifySiteverifyCalls() {
  const calls = jest.mocked(global.fetch).mock.calls;
  return calls.map(([, init]) => JSON.parse(String(init?.body)));
}

beforeEach(() => {
  counterRedis.reset();
  global.fetch = jest
    .fn()
    .mockImplementation(async () => Response.json({ success: true, hostname: 'localhost' }));
  process.env = {
    ...originalEnv,
    NEXTAUTH_SECRET: 'test-secret',
    TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
  };
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
});

afterEach(() => {
  global.fetch = originalFetch;
  process.env = originalEnv;
});

describe('POST /api/auth/verify-turnstile request body', () => {
  it('rejects oversized JSON without asking Siteverify', async () => {
    const response = await POST(createRequest(' '.repeat(8 * 1024) + '{"token":"fixture"}'));

    expect(response.status).toBe(413);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('returns 400 for malformed JSON body', async () => {
    const response = await POST(createRequest('not-json{'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Token is required' });
  });

  it('returns 400 when token is not a string', async () => {
    const response = await POST(createRequest(JSON.stringify({ token: { a: 1 } })));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Token is required' });
  });
});

describe('POST /api/auth/verify-turnstile provider verification', () => {
  const request = () => createRequest(JSON.stringify({ token: 'turnstile-token' }));

  it('rejects oversized tokens without asking Siteverify', async () => {
    const response = await POST(createRequest(JSON.stringify({ token: 'x'.repeat(2049) })));

    expect(response.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong hostname', { success: true, hostname: 'other.example' }, 200, 400],
    ['missing hostname', { success: true }, 200, 503],
    ['nonboolean success', { success: 'true', hostname: 'localhost' }, 200, 503],
    ['provider unavailable', { success: true, hostname: 'localhost' }, 502, 503],
  ] as const)('does not mint a cookie for %s', async (_label, payload, upstreamStatus, status) => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(Response.json(payload, { status: upstreamStatus }));

    const response = await POST(request());

    expect(response.status).toBe(status);
    expect(response.cookies.get('turnstile_jwt')).toBeUndefined();
  });

  it('allows the documented dummy hostname only with the local test secret', async () => {
    jest
      .mocked(global.fetch)
      .mockImplementation(async () => Response.json({ success: true, hostname: 'example.com' }));

    const refused = await POST(request());
    expect(refused.status).toBe(400);
    expect(refused.cookies.get('turnstile_jwt')).toBeUndefined();

    process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
    const accepted = await POST(request());
    expect(accepted.status).toBe(200);
    expect(accepted.cookies.get('turnstile_jwt')).toBeDefined();
  });

  it('bounds the provider call and leaves a timeout retryable without minting a cookie', async () => {
    const signal = AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
    const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(signal);
    try {
      jest.mocked(global.fetch).mockImplementationOnce(async (_input, init) => {
        init?.signal?.throwIfAborted();
        return Response.json({ success: true, hostname: 'localhost' });
      });

      const response = await POST(request());

      expect(response.status).toBe(503);
      expect(response.cookies.get('turnstile_jwt')).toBeUndefined();
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('POST /api/auth/verify-turnstile rate limit', () => {
  const verifyFrom = (address: string) =>
    POST(createRequest(JSON.stringify({ token: 'turnstile-token' }), address));

  it('stops asking Siteverify once one address spends its budget', async () => {
    for (let attempt = 0; attempt < 60; attempt++) {
      expect((await verifyFrom('1.2.3.4')).status).toBe(200);
    }

    const limited = await verifyFrom('1.2.3.4');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    expect(global.fetch).toHaveBeenCalledTimes(60);

    expect((await verifyFrom('5.6.7.8')).status).toBe(200);
  });

  it('refuses with a retryable 503 when the limiter cannot answer', async () => {
    counterRedis.takeDown();

    expect((await verifyFrom('1.2.3.4')).status).toBe(503);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/verify-turnstile client address', () => {
  it('binds the token and the siteverify check to the first hop of a forwarded chain', async () => {
    const response = await POST(
      createRequest(JSON.stringify({ token: 'turnstile-token' }), '1.2.3.4, 10.0.0.1, 10.0.0.2')
    );

    expect(response.status).toBe(200);
    expect(verifySiteverifyCalls()).toEqual([
      { secret: 'test-turnstile-secret', response: 'turnstile-token', remoteip: '1.2.3.4' },
    ]);

    const cookie = response.cookies.get('turnstile_jwt')?.value;
    expect(cookie).toBeDefined();
    const payload = jwt.verify(cookie ?? '', turnstileKey('test-secret'));
    expect(payload).toMatchObject({ ip: '1.2.3.4' });
  });

  it('signs the token with the Turnstile key, never the shared secret, for ten minutes', async () => {
    const response = await POST(createRequest(JSON.stringify({ token: 'turnstile-token' })));

    const cookie = response.cookies.get('turnstile_jwt');
    if (!cookie) throw new Error('expected a turnstile_jwt cookie');
    expect(cookie.maxAge).toBe(600);
    expect(jwt.decode(cookie.value, { complete: true })?.header).toMatchObject({
      alg: 'HS256',
      kid: 'hkdf-v1',
    });
    expect(() => jwt.verify(cookie.value, 'test-secret')).toThrow(jwt.JsonWebTokenError);
    const payload = jwt.verify(cookie.value, turnstileKey('test-secret'));
    if (typeof payload === 'string') throw new Error('expected a claims object');
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(600);
  });

  it('uses the selected verification and signing secrets without a fallback', async () => {
    const previousRead = globalThis.__kilocodeServerSecretRead;
    const body = JSON.stringify({ token: 'turnstile-token' });
    const missing = new Error('Selected Turnstile secret is missing');
    try {
      installServerSecretRead(async name => {
        if (name === 'TURNSTILE_SECRET_KEY') return 'selected-turnstile-secret';
        expect(name).toBe('NEXTAUTH_SECRET');
        return 'selected-session-secret';
      });
      const response = await POST(createRequest(body));
      expect(verifySiteverifyCalls()).toEqual([
        { secret: 'selected-turnstile-secret', response: 'turnstile-token', remoteip: '1.2.3.4' },
      ]);
      const cookie = response.cookies.get('turnstile_jwt')?.value ?? '';
      expect(jwt.verify(cookie, turnstileKey('selected-session-secret'))).toMatchObject({
        ip: '1.2.3.4',
      });

      jest.mocked(global.fetch).mockClear();
      installServerSecretRead(async () => {
        throw missing;
      });
      await expect(POST(createRequest(body))).rejects.toBe(missing);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = previousRead;
    }
  });

  it('refuses to mint a token without a resolvable client address', async () => {
    const response = await POST(createRequest(JSON.stringify({ token: 'turnstile-token' }), null));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Client address unavailable' });
    expect(response.cookies.get('turnstile_jwt')).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
