import { hkdfSync } from 'node:crypto';
import { NextRequest } from 'next/server';
import jwt from 'jsonwebtoken';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { captureException, captureMessage } from '@sentry/nextjs';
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

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

const ROUTE = '/api/auth/verify-turnstile';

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

describe('POST /api/auth/verify-turnstile siteverify failure attribution', () => {
  const request = () => createRequest(JSON.stringify({ token: 'turnstile-token' }), '192.0.2.1');
  const secrets = ['test-turnstile-secret', 'turnstile-token', '192.0.2.1'];

  function siteverifyEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
    return spy.mock.calls.flatMap(call => {
      try {
        const parsed = JSON.parse(String(call[0]));
        return parsed?.event === 'turnstile.siteverify.error' ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('logs and captures non-2xx Siteverify responses without reading the error body', async () => {
    const upstream = Response.json({ error: 'sensitive-upstream-body' }, { status: 502 });
    const jsonSpy = jest.spyOn(upstream, 'json');
    jest.mocked(global.fetch).mockResolvedValueOnce(upstream);

    const response = await POST(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Turnstile verification unavailable',
    });
    expect(response.cookies.get('turnstile_jwt')).toBeUndefined();
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(siteverifyEvents(errorSpy)).toEqual([
      {
        event: 'turnstile.siteverify.error',
        route: ROUTE,
        operation: 'siteverify_http',
        status: 502,
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('sensitive-upstream-body');
    expect(logged).not.toContain('test-turnstile-secret');
    expect(logged).not.toContain('turnstile-token');
    expect(logged).not.toContain('192.0.2.1');
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(captureMessage).toHaveBeenCalledWith('turnstile.siteverify.http_error', {
      level: 'error',
      tags: { route: ROUTE, operation: 'siteverify_http', status: 502 },
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('reports a Siteverify timeout with bounded attribution', async () => {
    const failure = new DOMException(
      'Timed out test-turnstile-secret turnstile-token 192.0.2.1',
      'TimeoutError'
    );
    jest.mocked(global.fetch).mockRejectedValueOnce(failure);

    const response = await POST(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Turnstile verification unavailable',
    });
    expect(siteverifyEvents(errorSpy)).toEqual([
      {
        event: 'turnstile.siteverify.error',
        route: ROUTE,
        operation: 'siteverify_fetch',
        errorName: 'TimeoutError',
      },
    ]);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain(failure.message);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBe(failure);
    expect(String((captured as Error).message)).not.toContain(failure.message);
    for (const secret of secrets) {
      expect(String((captured as Error).message)).not.toContain(secret);
      expect(String((captured as Error).stack)).not.toContain(secret);
    }
    expect(context).toEqual({ tags: { route: ROUTE, operation: 'siteverify_fetch' } });
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it('redacts the secret, submitted token, and client address from network failures', async () => {
    const failure = new TypeError(
      'fetch failed secret=test-turnstile-secret token=turnstile-token ip=192.0.2.1'
    );
    jest.mocked(global.fetch).mockRejectedValueOnce(failure);

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(siteverifyEvents(errorSpy)).toEqual([
      {
        event: 'turnstile.siteverify.error',
        route: ROUTE,
        operation: 'siteverify_fetch',
        errorName: 'TypeError',
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('test-turnstile-secret');
    expect(logged).not.toContain('turnstile-token');
    expect(logged).not.toContain('192.0.2.1');
    expect(logged).not.toContain(failure.message);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(captured).not.toBe(failure);
    const capturedError = captured as Error;
    expect(capturedError.message).toContain('[redacted]');
    expect(capturedError.stack).toContain('[redacted]');
    for (const secret of secrets) {
      expect(capturedError.message).not.toContain(secret);
      expect(capturedError.stack).not.toContain(secret);
    }
    expect(context).toEqual({ tags: { route: ROUTE, operation: 'siteverify_fetch' } });
  });

  it('reports JSON parse failures with bounded attribution and redaction', async () => {
    const failure = new SyntaxError(
      'malformed JSON test-turnstile-secret turnstile-token 192.0.2.1'
    );
    const upstream = new Response('{"success":', { status: 200 });
    jest.mocked(global.fetch).mockResolvedValueOnce(upstream);
    const actualParse = JSON.parse;
    const parseSpy = jest
      .spyOn(JSON, 'parse')
      .mockImplementationOnce(actualParse)
      .mockImplementationOnce(() => {
        throw failure;
      });

    let response: Response;
    let parseCalls = 0;
    try {
      response = await POST(request());
      parseCalls = parseSpy.mock.calls.length;
    } finally {
      parseSpy.mockRestore();
    }

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Turnstile verification unavailable',
    });
    expect(siteverifyEvents(errorSpy)).toEqual([
      {
        event: 'turnstile.siteverify.error',
        route: ROUTE,
        operation: 'siteverify_parse_json',
        errorName: 'SyntaxError',
      },
    ]);
    expect(parseCalls).toBe(2);
    expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain(failure.message);
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = jest.mocked(captureException).mock.calls[0] ?? [];
    const capturedError = captured as Error;
    for (const secret of secrets) {
      expect(capturedError.message).not.toContain(secret);
      expect(capturedError.stack).not.toContain(secret);
    }
    expect(context).toEqual({ tags: { route: ROUTE, operation: 'siteverify_parse_json' } });
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
    [
      'a malformed error name',
      Object.assign(new Error('failure'), { name: 'bad name sensitive' }),
      'Error',
    ],
  ])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
    jest.mocked(global.fetch).mockRejectedValueOnce(thrown);

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(siteverifyEvents(errorSpy)).toEqual([
      {
        event: 'turnstile.siteverify.error',
        route: ROUTE,
        operation: 'siteverify_fetch',
        errorName: expectedName,
      },
    ]);
    const logged = String(errorSpy.mock.calls[0]?.[0]);
    expect(logged).not.toContain('sensitive-string-throw');
    expect(logged).not.toContain('bad name sensitive');
    expect(captureException).toHaveBeenCalledTimes(1);
    const [captured, context] = jest.mocked(captureException).mock.calls[0] ?? [];
    expect(captured).toBeInstanceOf(Error);
    expect(context).toEqual({ tags: { route: ROUTE, operation: 'siteverify_fetch' } });
  });

  it.each([
    ['a successful verification', { success: true, hostname: 'localhost' }, 200],
    ['a rejected token', { success: false, 'error-codes': ['invalid-input-response'] }, 400],
    ['a schema mismatch', { success: true }, 503],
  ] as const)('stays quiet for a 200 OK %s', async (_label, payload, status) => {
    jest.mocked(global.fetch).mockResolvedValueOnce(Response.json(payload));

    const response = await POST(request());

    expect(response.status).toBe(status);
    expect(siteverifyEvents(errorSpy)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(captureMessage).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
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
