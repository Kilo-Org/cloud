import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createHmac, hkdfSync } from 'node:crypto';
import { verifyTurnstileJWT, type TurnstileJwtPayload } from './verify-turnstile-jwt';
import { LEGACY_RAW_SECRET_MAX_IAT, verifyPurposeJwt } from './purpose-jwt-secret';
import { TURNSTILE_VERIFICATION_TTL_SECONDS } from './turnstile-verification';
import jwt from 'jsonwebtoken';

// Mock Next.js server functions - must be before imports that use them
// Note: Next.js may show runtime warnings about calling cookies/headers outside request scope,
// but these are expected in test environment and the mocks will work correctly.
const mockCookiesGet = jest.fn();
const mockHeadersGet = jest.fn((name: string) => mockRequestHeaders[name]);

// Mock Next.js headers module - using any for test mocks is acceptable
jest.mock('next/headers', () => {
  return {
    cookies: jest.fn(() =>
      Promise.resolve({
        get: (name: string) => mockCookiesGet(name),
      })
    ),
    headers: jest.fn(() =>
      Promise.resolve({
        get: (name: string) => mockHeadersGet(name),
      })
    ),
  };
});

// Mock sentry logger
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));

const mockRedisSet = jest.fn();
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: jest.fn(async () => ({ set: mockRedisSet })),
}));

let mockRequestHeaders: Record<string, string> = {};

describe('verifyTurnstileJWT', () => {
  const testIP = '192.168.1.1';
  const testSecret = 'test-secret-key-for-testing-purposes-only';
  const originalEnv = process.env;

  function payloadFor(
    ip: string,
    overrides: Partial<TurnstileJwtPayload> = {}
  ): TurnstileJwtPayload {
    const now = Math.floor(Date.now() / 1000);
    return {
      guid: '00000000-0000-0000-0000-000000000000' as const,
      ip,
      action: 'sso-discovery',
      iat: now,
      exp: now + 600,
      ...overrides,
    };
  }

  function derivedKey(info: string) {
    return Buffer.from(hkdfSync('sha256', testSecret, '', info, 32));
  }

  /** A token as the verification route mints it: the Turnstile key, named by its `kid`. */
  function signedToken(
    ip: string,
    action: TurnstileJwtPayload['action'] = 'sso-discovery',
    overrides: Partial<TurnstileJwtPayload> = {}
  ) {
    return jwt.sign(payloadFor(ip, { action, ...overrides }), derivedKey('kilo:turnstile-jwt:v1'), {
      algorithm: 'HS256',
      keyid: 'hkdf-v1',
    });
  }

  /** A token as Web minted it before the purpose keys and actions: shared secret, no `kid`, no `action`. */
  function legacyToken(ip: string, iat: number) {
    return jwt.sign(
      {
        guid: '00000000-0000-0000-0000-000000000000',
        ip,
        iat,
        exp: iat + TURNSTILE_VERIFICATION_TTL_SECONDS,
      },
      testSecret,
      { algorithm: 'HS256' }
    );
  }

  let usedTokenKeys = new Set<string>();

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, NEXTAUTH_SECRET: testSecret };
    // The test env file labels itself as a Vercel environment; clear the labels
    // so each case picks the platform branch it means to exercise.
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    mockRequestHeaders = {};
    usedTokenKeys = new Set();
    mockRedisSet.mockReset();
    mockRedisSet.mockImplementation(
      async (key: string, _value: string, options?: { nx?: boolean }) => {
        if (options?.nx && usedTokenKeys.has(key)) return null;
        usedTokenKeys.add(key);
        return 'OK';
      }
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should successfully verify valid JWT with matching IP', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.token.ip).toBe(testIP);
      expect(result.token.guid).toBe('00000000-0000-0000-0000-000000000000');
    }
  });

  describe('pre-rollout tokens', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: LEGACY_RAW_SECRET_MAX_IAT * 1000 });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('accepts a pre-rollout token signed with the shared secret and issued by the cutoff', async () => {
      mockCookiesGet.mockReturnValue({ value: legacyToken(testIP, LEGACY_RAW_SECRET_MAX_IAT) });
      mockRequestHeaders = { 'x-forwarded-for': testIP };

      const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

      expect(result.success).toBe(true);
    });

    it('accepts a pre-rollout token without an action claim for a following auth step', async () => {
      mockCookiesGet.mockReturnValue({ value: legacyToken(testIP, LEGACY_RAW_SECRET_MAX_IAT) });
      mockRequestHeaders = { 'x-forwarded-for': testIP };

      const result = await verifyTurnstileJWT('test-context', 'magic-link');

      expect(result.success).toBe(true);
      if (result.success) expect(result.token.action).toBeUndefined();
    });

    it('refuses a shared-secret token without a key id issued after the rollout cutoff', async () => {
      mockCookiesGet.mockReturnValue({ value: legacyToken(testIP, LEGACY_RAW_SECRET_MAX_IAT + 1) });
      mockRequestHeaders = { 'x-forwarded-for': testIP };

      const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

      expect(result.success).toBe(false);
      if (!result.success) {
        await expect(result.response.json()).resolves.toEqual({
          error: 'Invalid security verification',
        });
      }
    });
  });

  it.each([
    ['null iat', { ...payloadFor(testIP), iat: null }],
    ['boolean false iat', { ...payloadFor(testIP), iat: false }],
    ['string "0" iat', { ...payloadFor(testIP), iat: '0' }],
    ['object iat', { ...payloadFor(testIP), iat: {} }],
    ['negative iat', { ...payloadFor(testIP), iat: -1 }],
  ] as const)(
    'refuses a kid-less raw-secret token with non-numeric or negative iat (%s)',
    async (_label, payload) => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString(
        'base64url'
      );
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = createHmac('sha256', testSecret).update(`${header}.${body}`).digest('base64url');
      await expect(verifyPurposeJwt('turnstile-jwt', `${header}.${body}.${sig}`)).rejects.toThrow(
        'jwt key id required'
      );
    }
  );

  it('refuses a kid-less raw-secret token whose decoded payload is JSON null', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from('null').toString('base64url');
    const sig = createHmac('sha256', testSecret).update(`${header}.${body}`).digest('base64url');
    await expect(verifyPurposeJwt('turnstile-jwt', `${header}.${body}.${sig}`)).rejects.toThrow(
      'jwt key id required'
    );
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

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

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

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(true);
  });

  it('should read the platform address when Vercel labels the request', async () => {
    process.env.VERCEL = '1';
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = {
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      'x-vercel-forwarded-for': `${testIP}, 10.0.0.2`,
    };

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(true);
  });

  it('should return error when the client address cannot be resolved', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Security verification failed');
    }
  });

  it('should return error when JWT cookie is missing', async () => {
    mockCookiesGet.mockReturnValue(undefined);

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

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

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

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

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(401);
      const data = await result.response.json();
      expect(data.error).toBe('Security verification failed');
    }
  });

  it('rejects a token minted for another auth action', async () => {
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP, 'magic-link') });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(false);
    if (!result.success) expect(result.response.status).toBe(401);
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it('accepts a post-discovery token for magic-link and oauth, never sso-discovery', async () => {
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    mockCookiesGet.mockReturnValue({
      value: signedToken(testIP, 'post-discovery', {
        guid: '00000000-0000-4000-8000-000000000001',
      }),
    });
    await expect(verifyTurnstileJWT('test-context', 'sso-discovery')).resolves.toMatchObject({
      success: false,
    });

    mockCookiesGet.mockReturnValue({
      value: signedToken(testIP, 'post-discovery', {
        guid: '00000000-0000-4000-8000-000000000002',
      }),
    });
    await expect(verifyTurnstileJWT('test-context', 'magic-link')).resolves.toMatchObject({
      success: true,
    });

    mockCookiesGet.mockReturnValue({
      value: signedToken(testIP, 'post-discovery', {
        guid: '00000000-0000-4000-8000-000000000003',
      }),
    });
    await expect(verifyTurnstileJWT('test-context', 'oauth')).resolves.toMatchObject({
      success: true,
    });
  });

  it('rejects a token whose lifetime exceeds the verification window', async () => {
    const now = Math.floor(Date.now() / 1000);
    mockCookiesGet.mockReturnValue({
      value: signedToken(testIP, 'sso-discovery', { iat: now, exp: now + 601 }),
    });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(false);
    if (!result.success) expect(result.response.status).toBe(401);
    expect(mockRedisSet).not.toHaveBeenCalled();
  });

  it('consumes the token guid atomically and refuses a replay', async () => {
    const used = new Set<string>();
    mockRedisSet.mockImplementation(
      async (key: string, _value: string, options?: { nx?: boolean }) => {
        if (options?.nx && used.has(key)) return null;
        used.add(key);
        return 'OK';
      }
    );
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const first = await verifyTurnstileJWT('test-context', 'sso-discovery');
    expect(first.success).toBe(true);

    const second = await verifyTurnstileJWT('test-context', 'sso-discovery');
    expect(second.success).toBe(false);
    if (!second.success) {
      expect(second.response.status).toBe(401);
      await expect(second.response.json()).resolves.toEqual({
        error: 'Security verification already used',
      });
    }
  });

  it('fails closed with 503 when the replay store is unavailable', async () => {
    mockRedisSet.mockRejectedValue(new Error('redis unavailable'));
    mockCookiesGet.mockReturnValue({ value: signedToken(testIP) });
    mockRequestHeaders = { 'x-forwarded-for': testIP };

    const result = await verifyTurnstileJWT('test-context', 'sso-discovery');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.response.status).toBe(503);
      await expect(result.response.json()).resolves.toEqual({
        error: 'Security verification unavailable',
      });
    }
  });
});
