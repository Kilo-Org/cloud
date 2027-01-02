import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createHmac, hkdfSync } from 'node:crypto';
import { verifyTurnstileJWT, type TurnstileJwtPayload } from './verify-turnstile-jwt';
import jwt from 'jsonwebtoken';

// Mock Next.js server functions - must be before imports that use them
// Note: Next.js may show runtime warnings about calling cookies/headers outside request scope,
// but these are expected in test environment and the mocks will work correctly.
const mockCookiesGet = jest.fn();
const mockCookiesDelete = jest.fn();
const mockHeadersGet = jest.fn((name: string) => mockRequestHeaders[name]);

// Mock Next.js headers module - using any for test mocks is acceptable
jest.mock('next/headers', () => {
  return {
    cookies: jest.fn(() =>
      Promise.resolve({
        get: (name: string) => mockCookiesGet(name),
        delete: (name: string) => mockCookiesDelete(name),
      })
    ),
    headers: jest.fn(() =>
      Promise.resolve({
        get: (name: string) => mockHeadersGet(name),
      })
    ),
  };
});

// In-memory Redis mock that preserves NX semantics so single-use consumption is exercised.
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, string>();
  let fail = false;
  const applySet = (
    key: string,
    value: string,
    options?: { nx?: boolean; ex?: number }
  ): string | null => {
    if (fail) throw new Error('redis unavailable');
    if (options?.nx && store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  };
  const client = {
    set: jest.fn(async (key: string, value: string, options?: { nx?: boolean; ex?: number }) =>
      applySet(key, value, options)
    ),
    multi: jest.fn(() => {
      const commands: Array<[string, string, { nx?: boolean; ex?: number } | undefined]> = [];
      const chain = {
        set: (key: string, value: string, options?: { nx?: boolean; ex?: number }) => {
          commands.push([key, value, options]);
          return chain;
        },
        exec: async () => commands.map(([key, value, options]) => applySet(key, value, options)),
      };
      return chain;
    }),
  };
  return {
    getRedisClient: jest.fn(async () => client),
    __redisState: {
      store,
      setFail(value: boolean) {
        fail = value;
      },
    },
  };
});

const { __redisState: mockRedisState } = jest.requireMock<{
  __redisState: { store: Map<string, string>; setFail: (value: boolean) => void };
}>('@kilocode/web-shared/lib/redis');

// Mock sentry logger
jest.mock('@kilocode/web-shared/lib/utils.server', () => {
  const warn = jest.fn();
  return {
    sentryLogger: jest.fn(() => warn),
    __mockWarnInSentry: warn,
  };
});

const { __mockWarnInSentry: mockWarnInSentry } = jest.requireMock<{
  __mockWarnInSentry: jest.Mock;
}>('@kilocode/web-shared/lib/utils.server');

let mockRequestHeaders: Record<string, string> = {};

describe('verifyTurnstileJWT', () => {
  const testIP = '192.168.1.1';
  const testSecret = 'test-secret-key-for-testing-purposes-only';
  const originalEnv = process.env;

  function payloadFor(ip: string): TurnstileJwtPayload {
    return {
      guid: '00000000-0000-0000-0000-000000000000' as const,
      ip,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    };
  }

  function derivedKey(info: string) {
    return Buffer.from(hkdfSync('sha256', testSecret, '', info, 32));
  }

  /** A token as the verification route mints it: the Turnstile key, named by its `kid`. */
  function signedToken(ip: string) {
    return jwt.sign(payloadFor(ip), derivedKey('kilo:turnstile-jwt:v1'), {
      algorithm: 'HS256',
      keyid: 'hkdf-v1',
    });
  }

  /** A token as Web minted it before the purpose keys: the shared secret and no `kid`. */
  function legacyToken(ip: string, iat: number) {
    return jwt.sign({ ...payloadFor(ip), iat }, testSecret, { algorithm: 'HS256' });
  }

  /** A validly signed token carrying an arbitrary payload to exercise claim validation. */
  function signedPayload(payload: unknown) {
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'hkdf-v1' })
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', derivedKey('kilo:turnstile-jwt:v1'))
      .update(`${header}.${body}`)
      .digest('base64url');
    return `${header}.${body}.${sig}`;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisState.store.clear();
    mockRedisState.setFail(false);
    process.env = { ...originalEnv, NEXTAUTH_SECRET: testSecret };
    // The test env file labels itself as a Vercel environment; clear the labels
    // so each case picks the platform branch it means to exercise.
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    mockRequestHeaders = {};
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should successfully verify valid JWT with matching IP', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.token.ip).toBe(testIP);
      expect(result.token.guid).toBe('00000000-0000-0000-0000-000000000000');
    }
    expect(mockCookiesDelete).toHaveBeenCalledWith('turnstile_jwt');
  });

  it('rejects replaying the same token in a second request', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const first = await verifyTurnstileJWT('test-context');
    const replay = await verifyTurnstileJWT('test-context');

    expect(first.success).toBe(true);
    expect(replay.success).toBe(false);
    if (!replay.success) {
      expect(replay.response.status).toBe(401);
      await expect(replay.response.json()).resolves.toEqual({
        error: 'Security verification already used',
      });
    }
    expect([...mockRedisState.store.keys()]).toEqual([
      'turnstile:used:v1:00000000-0000-0000-0000-000000000000:auth',
      'turnstile:used:v1:00000000-0000-0000-0000-000000000000:discovery',
    ]);
  });

  it('allows one discovery request followed by one auth request', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const discovery = await verifyTurnstileJWT('test-context', 'discovery');
    const auth = await verifyTurnstileJWT('test-context', 'auth');

    expect(discovery.success).toBe(true);
    expect(auth.success).toBe(true);
  });

  it('rejects discovery after auth has consumed the token', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    expect((await verifyTurnstileJWT('test-context', 'auth')).success).toBe(true);
    const discovery = await verifyTurnstileJWT('test-context', 'discovery');

    expect(discovery.success).toBe(false);
    if (!discovery.success) {
      expect(discovery.response.status).toBe(401);
    }
  });

  it('rejects a second discovery request', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    expect((await verifyTurnstileJWT('test-context', 'discovery')).success).toBe(true);
    const replay = await verifyTurnstileJWT('test-context', 'discovery');

    expect(replay.success).toBe(false);
    if (!replay.success) {
      expect(replay.response.status).toBe(401);
    }
  });

  it('fails closed with 503 when Redis is unavailable during consumption', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };
    mockRedisState.setFail(true);

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(503);
      await expect(result.response.json()).resolves.toEqual({
        error: 'Security verification unavailable',
      });
    }
    expect(mockCookiesDelete).not.toHaveBeenCalled();
  });

  it('refuses a shared-secret token without a key id', async () => {
    mockCookiesGet.mockReturnValue({ value: legacyToken(testIP, Math.floor(Date.now() / 1000)) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      await expect(result.response.json()).resolves.toEqual({
        error: 'Invalid security verification',
      });
    }
  });

  it.each([
    ['the shared secret under the Turnstile key id', testSecret, 'hkdf-v1'],
    [
      'the account-linking key under the Turnstile key id',
      derivedKey('kilo:account-linking-session:v1'),
      'hkdf-v1',
    ],
    ['the Turnstile key without its key id', derivedKey('kilo:turnstile-jwt:v1'), undefined],
    ['an unknown key id', testSecret, 'other'],
  ] as const)('refuses a token signed with %s', async (_label, key, keyid) => {
    mockCookiesGet.mockReturnValue({
      value: jwt.sign(payloadFor(testIP), key, {
        algorithm: 'HS256',
        ...(keyid === undefined ? {} : { keyid }),
      }),
    });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      await expect(result.response.json()).resolves.toEqual({
        error: 'Invalid security verification',
      });
    }
  });

  it.each([
    ['null iat', { ...payloadFor(testIP), iat: null }],
    ['boolean false iat', { ...payloadFor(testIP), iat: false }],
    ['string "0" iat', { ...payloadFor(testIP), iat: '0' }],
    ['object iat', { ...payloadFor(testIP), iat: {} }],
    ['negative iat', { ...payloadFor(testIP), iat: -1 }],
  ] as const)(
    'refuses a validly signed token with non-numeric or negative iat (%s)',
    async (_label, payload) => {
      mockCookiesGet.mockReturnValue({ value: signedPayload(payload) });
      mockRequestHeaders = { 'x-forwarded-for': testIP };

      const result = await verifyTurnstileJWT('test-context');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.response.status).toBe(401);
        await expect(result.response.json()).resolves.toEqual({
          error: 'Invalid security verification',
        });
      }
    }
  );

  it('refuses a validly signed token whose decoded payload is JSON null', async () => {
    mockCookiesGet.mockReturnValue({ value: signedPayload(null) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      await expect(result.response.json()).resolves.toEqual({
        error: 'Invalid security verification',
      });
    }
  });

  it('should accept a forwarded chain whose client hop is the recorded address', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': `${testIP}, 10.0.0.1` };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(true);
  });

  it('should read the platform address when Vercel labels the request', async () => {
    process.env.VERCEL = '1';
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = {
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      'x-vercel-forwarded-for': `${testIP}, 10.0.0.2`,
    };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(true);
  });

  it('should return error when the client address cannot be resolved', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });

    const result = await verifyTurnstileJWT('test-context', 'discovery');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Security verification failed');
    }
    expect(mockWarnInSentry).toHaveBeenCalledWith('SECURITY: IP mismatch', {
      scope: 'discovery',
      outcome: 'address_unresolved',
    });
    expect(JSON.stringify(mockWarnInSentry.mock.calls)).not.toContain(testIP);
  });

  it('should return error when JWT cookie is missing', async () => {
    mockCookiesGet.mockReturnValue(undefined);

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Security verification required');
    }
  });

  it('should return error for invalid JWT (malformed, expired, or wrong secret)', async () => {
    const invalidToken = 'invalid.jwt.token';

    mockCookiesGet.mockReturnValue({ value: invalidToken });

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Invalid security verification');
    }
  });

  it('should return error when IP addresses do not match', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': '10.0.0.1' };

    const result = await verifyTurnstileJWT('test-context');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Security verification failed');
    }
    expect(mockWarnInSentry).toHaveBeenCalledWith('SECURITY: IP mismatch', {
      scope: 'auth',
      outcome: 'address_mismatch',
    });
    const serializedLogs = JSON.stringify(mockWarnInSentry.mock.calls);
    expect(serializedLogs).not.toContain(testIP);
    expect(serializedLogs).not.toContain('10.0.0.1');
  });
});
