import { verifyAppleJwtWithJwks, AppleJwtClientError } from '@/lib/auth/apple-jwks';
import { OAuth2Client } from 'google-auth-library';
import type jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

// The app-wide `jsonwebtoken` module augmentation (see types/next-auth.d.ts) adds
// kiloUserId/version to JwtPayload for internal service tokens; irrelevant to Apple's
// payload shape, so cast test fixtures rather than pad them with unrelated fields.
const applePayload = (fields: Record<string, unknown>) => fields as unknown as jwt.JwtPayload;

jest.mock('@/lib/auth/apple-jwks', () => ({
  ...jest.requireActual('@/lib/auth/apple-jwks'),
  verifyAppleJwtWithJwks: jest.fn(),
}));
jest.mock('google-auth-library');
// GOOGLE_IOS_CLIENT_ID is mutable (via the getter) so a test can simulate it being unset.
const mockConfig = {
  GOOGLE_IOS_CLIENT_ID: 'ios-client-id',
  APPLE_APP_BUNDLE_ID: 'com.kilocode.kiloapp',
};
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  GOOGLE_CLIENT_ID: 'web-client-id',
  get GOOGLE_IOS_CLIENT_ID() {
    return mockConfig.GOOGLE_IOS_CLIENT_ID;
  },
  get APPLE_APP_BUNDLE_ID() {
    return mockConfig.APPLE_APP_BUNDLE_ID;
  },
}));
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) => process.env[name],
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { set: jest.fn(), multi: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: jest.fn(async () => true),
}));

import {
  verifyNativeAppleIdToken,
  verifyNativeGoogleIdToken,
  exchangeNativeGoogleAuthCode,
  NativeIdTokenError,
  NonceStoreUnavailableError,
} from './native-id-tokens';
import { GOOGLE_CLIENT_ID, GOOGLE_IOS_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);
import { isReleaseToggleEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { captureMessage } from '@sentry/nextjs';

const mockIsReleaseToggleEnabled = jest.mocked(isReleaseToggleEnabled);
const mockCaptureMessage = jest.mocked(captureMessage);
const mockRedisMulti = jest.mocked(redisClient.multi);

type RedisSetCommand = [key: string, value: string, options: { nx: boolean; ex: number }];

const identityTokenDigest = (idToken: string) => createHash('sha256').update(idToken).digest('hex');

/**
 * Install a transaction mock that records every command it stages and answers
 * `exec` with the supplied results.
 */
function mockAcceptanceTransaction(exec: () => Promise<Array<string | null>>): RedisSetCommand[] {
  const commands: RedisSetCommand[] = [];
  const chain = {
    set: (key: string, value: string, options: { nx: boolean; ex: number }) => {
      commands.push([key, value, options]);
      return chain;
    },
    exec: () => exec(),
  };
  mockRedisMulti.mockReturnValue(chain as never);
  return commands;
}

const mockVerifyAppleJwtWithJwks = jest.mocked(verifyAppleJwtWithJwks);
const mockGetFederatedSignonCertsAsync = jest.fn();
const mockVerifySignedJwtWithCertsAsync = jest.fn();
const mockGetToken = jest.fn();
const mockVerifyIdToken = jest.fn();

(OAuth2Client as unknown as jest.Mock).mockImplementation(() => ({
  getFederatedSignonCertsAsync: mockGetFederatedSignonCertsAsync,
  verifySignedJwtWithCertsAsync: mockVerifySignedJwtWithCertsAsync,
  getToken: mockGetToken,
  verifyIdToken: mockVerifyIdToken,
}));

describe('verifyNativeAppleIdToken', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.APPLE_APP_BUNDLE_ID = 'com.kilocode.kiloapp';
    jest.mocked(redisClient.set).mockResolvedValue('OK');
    mockAcceptanceTransaction(async () => ['OK', 'OK']);
    mockIsReleaseToggleEnabled.mockResolvedValue(true);
    delete process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE;
  });

  it('verifies against the configured Apple bundle ID and returns sub/email', async () => {
    mockConfig.APPLE_APP_BUNDLE_ID = 'com.kilocode.kiloapp.dev';
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: createHash('sha256').update('audience-nonce').digest('hex'),
      })
    );

    const result = await verifyNativeAppleIdToken('a-token', 'audience-nonce');

    expect(mockVerifyAppleJwtWithJwks).toHaveBeenCalledWith('a-token', 'com.kilocode.kiloapp.dev');
    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
  });

  it('falls back to the default bundle ID when APPLE_APP_BUNDLE_ID is not configured', async () => {
    mockConfig.APPLE_APP_BUNDLE_ID = '';
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: createHash('sha256').update('fallback-nonce').digest('hex'),
      })
    );

    const result = await verifyNativeAppleIdToken('a-token', 'fallback-nonce');

    expect(mockVerifyAppleJwtWithJwks).toHaveBeenCalledWith('a-token', 'com.kilocode.kiloapp');
    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
  });

  it('accepts a string "true" email_verified claim', async () => {
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: 'true',
        nonce: createHash('sha256').update('verified-claim-nonce').digest('hex'),
      })
    );

    const result = await verifyNativeAppleIdToken('a-token', 'verified-claim-nonce');
    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
  });

  it('throws when email is missing', async () => {
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email_verified: true })
    );

    await expect(verifyNativeAppleIdToken('a-token', 'missing-email-nonce')).rejects.toThrow();
  });

  it('throws when email_verified is not true', async () => {
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: false })
    );

    await expect(verifyNativeAppleIdToken('a-token', 'unverified-email-nonce')).rejects.toThrow();
  });

  it('propagates AppleJwtClientError from the underlying jwks verifier', async () => {
    mockVerifyAppleJwtWithJwks.mockRejectedValue(new AppleJwtClientError('bad jwt'));

    await expect(verifyNativeAppleIdToken('bad-token', 'any-nonce')).rejects.toThrow(
      AppleJwtClientError
    );
  });

  // C12: Apple nonce binding
  it('accepts a token when the nonce digest matches the sent raw nonce', async () => {
    const rawNonce = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
      })
    );
    const commands = mockAcceptanceTransaction(async () => ['OK', 'OK']);

    const result = await verifyNativeAppleIdToken('a-token', rawNonce);
    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
    expect(commands).toEqual([
      [`auth:apple-signin-nonce:${expectedDigest}`, '1', { nx: true, ex: 900 }],
      [`auth:apple-signin-token:${identityTokenDigest('a-token')}`, '1', { nx: true, ex: 900 }],
    ]);
  });

  it('throws NativeIdTokenError when the nonce does not match', async () => {
    const rawNonce = 'correct-raw-nonce-that-client-sent';
    // Apple embeds the digest of whatever nonce Apple received.  If the token
    // contains a different nonce, the server must reject it.
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: 'wrong-nonce-digest',
      })
    );

    await expect(verifyNativeAppleIdToken('a-token', rawNonce)).rejects.toThrow(NativeIdTokenError);
    await expect(verifyNativeAppleIdToken('a-token', rawNonce)).rejects.toThrow(
      'Apple nonce mismatch'
    );
  });

  it('accepts a nonce digest only once', async () => {
    const rawNonce = 'second-use-raw-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
      })
    );
    mockAcceptanceTransaction(async () => [null, 'OK']);
    await expect(verifyNativeAppleIdToken('a-token', rawNonce)).rejects.toThrow(
      'Apple nonce already used'
    );
  });

  it('refuses a token whose identity record is already present', async () => {
    const rawNonce = 'spent-token-raw-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
      })
    );
    mockAcceptanceTransaction(async () => ['OK', null]);

    await expect(verifyNativeAppleIdToken('a-token', rawNonce)).rejects.toThrow(
      'Apple ID token already used'
    );
  });

  it('refuses the sign-in when the acceptance records cannot be written', async () => {
    const rawNonce = 'store-unavailable-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
        exp: Math.floor(Date.now() / 1000) + 600,
      })
    );
    mockAcceptanceTransaction(async () => {
      throw new Error('upstash unreachable');
    });

    await expect(verifyNativeAppleIdToken('a-token', rawNonce)).rejects.toThrow(
      NonceStoreUnavailableError
    );
  });

  it('derives the record TTL from the token expiry, capped at ten minutes', async () => {
    const rawNonce = 'ttl-derivation-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    );

    const commands = mockAcceptanceTransaction(async () => ['OK', 'OK']);
    await verifyNativeAppleIdToken('a-token', rawNonce);
    const options = commands[0][2];
    expect(options.nx).toBe(true);
    // The record outlives the token by the 300-second acceptance skew.
    expect(options.ex).toBeLessThanOrEqual(600);
    expect(options.ex).toBeGreaterThan(590);
    expect(commands[1][2].ex).toBe(options.ex);
  });

  it('caps the record TTL at ten minutes plus skew for a long-lived token', async () => {
    const rawNonce = 'ttl-cap-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    );

    const commands = mockAcceptanceTransaction(async () => ['OK', 'OK']);
    await verifyNativeAppleIdToken('a-token', rawNonce);
    expect(commands[0][2]).toEqual({ nx: true, ex: 900 });
    expect(commands[1][2]).toEqual({ nx: true, ex: 900 });
  });

  it('uses the ten-minute cap when the token carries no exp claim', async () => {
    const rawNonce = 'ttl-default-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
      })
    );

    const commands = mockAcceptanceTransaction(async () => ['OK', 'OK']);
    await verifyNativeAppleIdToken('a-token', rawNonce);
    expect(commands[0][2]).toEqual({ nx: true, ex: 900 });
    expect(commands[1][2]).toEqual({ nx: true, ex: 900 });
  });

  it('keys the token record on the signing input so a re-encoded signature cannot replay', async () => {
    const rawNonce = 'signing-input-nonce';
    const expectedDigest = createHash('sha256').update(rawNonce).digest('hex');
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: expectedDigest,
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    );
    const commands = mockAcceptanceTransaction(async () => ['OK', 'OK', 'OK']);

    await verifyNativeAppleIdToken('header.payload.signature-a', rawNonce);

    const keys = commands.map(command => command[0]);
    expect(keys).toContain(`auth:apple-signin-token:${identityTokenDigest('header.payload')}`);
    expect(keys).toContain(
      `auth:apple-signin-token:${identityTokenDigest('header.payload.signature-a')}`
    );
  });

  it('refuses a token whose lifetime outruns the single-use record bound', async () => {
    const now = Math.floor(Date.now() / 1000);
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        iat: now,
        exp: now + 86_400,
      })
    );

    await expect(verifyNativeAppleIdToken('a-token', 'any-nonce')).rejects.toThrow(
      'Apple ID token lifetime exceeds the accepted bound'
    );
  });

  it('requires the nonce field after the transition closes', async () => {
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
    );

    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('refuses a nonce-bearing assertion presented without the nonce even during the transition', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: 'digest-the-client-never-sent',
      })
    );

    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(redisClient.set).not.toHaveBeenCalled();
  });

  it('allows requests before the transition closes', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
    );

    const result = await verifyNativeAppleIdToken('a-token');
    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
    expect(mockCaptureMessage).toHaveBeenCalledWith('native_apple_nonce_legacy_count: 1');
  });

  it('keeps the transition off when the toggle is off', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    const previousNodeEnv = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: 'production' });
    try {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );
      mockIsReleaseToggleEnabled.mockResolvedValue(false);

      await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
    }
  });

  it('honors the toggle in production mode', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    const previousNodeEnv = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: 'production' });
    try {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );
      mockIsReleaseToggleEnabled.mockResolvedValue(true);

      const result = await verifyNativeAppleIdToken('a-token');
      expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
      expect(mockIsReleaseToggleEnabled).toHaveBeenCalled();
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
    }
  });

  it('keeps the requirement after the transition closes', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() - 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
    );

    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('applies the transition deadline', async () => {
    const now = new Date('2026-10-22T12:00:00.000Z');
    jest.useFakeTimers({ now });
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = now.toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
    );

    try {
      await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    } finally {
      delete process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE;
      jest.useRealTimers();
    }
  });

  it('keeps the requirement when the toggle check cannot complete', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockIsReleaseToggleEnabled.mockRejectedValue(new Error('posthog down'));
    const previousNodeEnv = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: 'production' });
    try {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );

      await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
    }
  });

  it('opens the transition in development with the explicit local opt-in', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    const previousNodeEnv = process.env.NODE_ENV;
    const previousVercelEnv = process.env.VERCEL_ENV;
    delete process.env.VERCEL_ENV;
    Object.assign(process.env, { NODE_ENV: 'development' });
    process.env.NATIVE_APPLE_NONCE_TRANSITION_LOCAL = 'true';
    try {
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );

      const result = await verifyNativeAppleIdToken('a-token');
      expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
      expect(mockIsReleaseToggleEnabled).not.toHaveBeenCalled();
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
      if (previousVercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      } else {
        process.env.VERCEL_ENV = previousVercelEnv;
      }
      delete process.env.NATIVE_APPLE_NONCE_TRANSITION_LOCAL;
    }
  });

  it('keeps the transition closed under Vercel even with the local opt-in', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    const previousNodeEnv = process.env.NODE_ENV;
    const previousVercelEnv = process.env.VERCEL_ENV;
    Object.assign(process.env, { NODE_ENV: 'development', VERCEL_ENV: 'production' });
    process.env.NATIVE_APPLE_NONCE_TRANSITION_LOCAL = 'true';
    try {
      mockIsReleaseToggleEnabled.mockResolvedValue(false);
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );

      await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
      if (previousVercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      } else {
        process.env.VERCEL_ENV = previousVercelEnv;
      }
      delete process.env.NATIVE_APPLE_NONCE_TRANSITION_LOCAL;
    }
  });

  it('keeps the transition closed in development without the local opt-in', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    const previousNodeEnv = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: 'development' });
    delete process.env.NATIVE_APPLE_NONCE_TRANSITION_LOCAL;
    try {
      mockIsReleaseToggleEnabled.mockResolvedValue(false);
      mockVerifyAppleJwtWithJwks.mockResolvedValue(
        applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
      );

      await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NativeIdTokenError);
    } finally {
      Object.assign(process.env, { NODE_ENV: previousNodeEnv });
    }
  });

  // Single-use identity token record
  it('records the identity token once when a transition request is accepted', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
    );

    const result = await verifyNativeAppleIdToken('a-token');

    expect(result).toEqual({ sub: 'apple-sub-1', email: 'user@example.com' });
    expect(mockRedisMulti).not.toHaveBeenCalled();
    expect(redisClient.set).toHaveBeenCalledTimes(1);
    expect(redisClient.set).toHaveBeenCalledWith(
      `auth:apple-signin-token:${identityTokenDigest('a-token')}`,
      '1',
      { nx: true, ex: 900 }
    );
  });

  it('derives the identity token record expiry from the token expiry', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    );

    await verifyNativeAppleIdToken('a-token');
    const options = jest.mocked(redisClient.set).mock.calls[0][2] as { nx: boolean; ex: number };
    expect(options.nx).toBe(true);
    expect(options.ex).toBeLessThanOrEqual(600);
    expect(options.ex).toBeGreaterThan(590);
  });

  it('refuses a second acceptance of the same identity token', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    );
    // First exchange stores the record; the repeat finds it already present.
    jest.mocked(redisClient.set).mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    await verifyNativeAppleIdToken('a-token');

    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(
      'Apple ID token already used'
    );
  });

  it('refuses the sign-in when the identity token record cannot be written', async () => {
    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({ sub: 'apple-sub-1', email: 'user@example.com', email_verified: true })
    );
    jest.mocked(redisClient.set).mockRejectedValue(new Error('upstash unreachable'));

    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow(NonceStoreUnavailableError);
  });

  it('refuses an identity token the nonce path already accepted when it arrives without a nonce', async () => {
    const rawNonce = 'cross-path-raw-nonce';
    mockVerifyAppleJwtWithJwks.mockResolvedValue(
      applePayload({
        sub: 'apple-sub-1',
        email: 'user@example.com',
        email_verified: true,
        nonce: createHash('sha256').update(rawNonce).digest('hex'),
        exp: Math.floor(Date.now() / 1000) + 300,
      })
    );
    // The nonce acceptance commits, then the repeat finds the token record present.
    mockAcceptanceTransaction(async () => ['OK', 'OK']);
    jest.mocked(redisClient.set).mockResolvedValue(null);

    await verifyNativeAppleIdToken('a-token', rawNonce);

    process.env.NATIVE_APPLE_NONCE_REQUIRED_SINCE = new Date(Date.now() + 60_000).toISOString();
    // Every nonce-bearing Apple assertion now requires the caller's raw nonce even before the
    // rollout deadline, so replaying it without a nonce fails closed immediately.
    await expect(verifyNativeAppleIdToken('a-token')).rejects.toThrow('Apple nonce missing');
  });
});

describe('verifyNativeGoogleIdToken', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.GOOGLE_IOS_CLIENT_ID = 'ios-client-id';
    mockGetFederatedSignonCertsAsync.mockResolvedValue({ certs: { key: 'certificate' } });
    jest.mocked(redisClient.set).mockResolvedValue('OK');
  });

  it('verifies against [GOOGLE_CLIENT_ID, GOOGLE_IOS_CLIENT_ID] audience and returns the payload', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
        name: 'User Name',
        picture: 'https://example.com/pic.png',
        hd: 'example.com',
      }),
    });

    const result = await verifyNativeGoogleIdToken('g-token');

    expect(mockVerifySignedJwtWithCertsAsync).toHaveBeenCalledWith(
      'g-token',
      { key: 'certificate' },
      ['web-client-id', 'ios-client-id'],
      ['accounts.google.com', 'https://accounts.google.com']
    );
    expect(result).toEqual({
      sub: 'google-sub-1',
      email: 'user@example.com',
      name: 'User Name',
      picture: 'https://example.com/pic.png',
      hd: 'example.com',
    });
  });

  it('throws when email_verified is not true', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: false,
      }),
    });

    await expect(verifyNativeGoogleIdToken('g-token')).rejects.toThrow();
  });

  it('throws when email_verified is undefined', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: undefined,
      }),
    });

    await expect(verifyNativeGoogleIdToken('g-token')).rejects.toThrow(NativeIdTokenError);
  });

  it('throws when verifySignedJwtWithCertsAsync rejects (invalid token)', async () => {
    mockVerifySignedJwtWithCertsAsync.mockRejectedValue(new Error('Wrong number of segments'));

    await expect(verifyNativeGoogleIdToken('bad-token')).rejects.toThrow(NativeIdTokenError);
  });

  it('preserves Google certificate-fetch failures as server errors', async () => {
    const providerError = new Error('Failed to retrieve verification certificates: network');
    mockGetFederatedSignonCertsAsync.mockRejectedValue(providerError);

    await expect(verifyNativeGoogleIdToken('g-token')).rejects.toBe(providerError);
  });

  it('filters out an empty GOOGLE_IOS_CLIENT_ID from the audience list', async () => {
    mockConfig.GOOGLE_IOS_CLIENT_ID = '';
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });

    await verifyNativeGoogleIdToken('g-token');

    expect(mockVerifySignedJwtWithCertsAsync).toHaveBeenCalledWith(
      'g-token',
      { key: 'certificate' },
      ['web-client-id'],
      ['accounts.google.com', 'https://accounts.google.com']
    );
  });

  it('records the verified token once, keyed on its digest', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    });

    await verifyNativeGoogleIdToken('g-token');

    const [key, value, options] = jest.mocked(redisClient.set).mock.calls[0] as [
      string,
      string,
      { nx: boolean; ex: number },
    ];
    expect(key).toBe(
      `auth:google-signin-token:${createHash('sha256').update('g-token').digest('hex')}`
    );
    expect(value).toBe('1');
    expect(options.nx).toBe(true);
    expect(options.ex).toBeGreaterThan(590);
    expect(options.ex).toBeLessThanOrEqual(600);
  });

  it('refuses a token that was already spent', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });
    jest.mocked(redisClient.set).mockResolvedValue(null);

    await expect(verifyNativeGoogleIdToken('g-token')).rejects.toThrow(
      'Google ID token already used'
    );
  });

  it('accepts only one overlapping verification of the same Google token', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });
    jest.mocked(redisClient.set).mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    const results = await Promise.allSettled([
      verifyNativeGoogleIdToken('g-token'),
      verifyNativeGoogleIdToken('g-token'),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  });

  it('caps the record TTL at the longest Google token lifetime', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 7200,
      }),
    });

    await verifyNativeGoogleIdToken('g-token');

    const options = jest.mocked(redisClient.set).mock.calls[0][2] as { ex: number };
    expect(options.ex).toBe(3900);
  });

  it('uses the lifetime cap when the token carries no exp claim', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });

    await verifyNativeGoogleIdToken('g-token');

    const options = jest.mocked(redisClient.set).mock.calls[0][2] as { ex: number };
    expect(options.ex).toBe(3900);
  });

  it('refuses the sign-in when the single-use record cannot be written', async () => {
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });
    jest.mocked(redisClient.set).mockRejectedValue(new Error('upstash unreachable'));

    await expect(verifyNativeGoogleIdToken('g-token')).rejects.toThrow(NonceStoreUnavailableError);
  });

  it('writes no record for a token the verifier rejects', async () => {
    mockVerifySignedJwtWithCertsAsync.mockRejectedValue(new Error('invalid signature'));

    await expect(verifyNativeGoogleIdToken('bad-token')).rejects.toThrow(NativeIdTokenError);
    expect(redisClient.set).not.toHaveBeenCalled();
  });
});

describe('exchangeNativeGoogleAuthCode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      GOOGLE_CLIENT_SECRET: 'web-client-secret',
    });
    jest.mocked(redisClient.set).mockResolvedValue('OK');
    // Every exchange fetches the certificates before it redeems the code, so
    // each case starts with a served set. A case that exercises the fault
    // overrides this with its own rejection.
    mockGetFederatedSignonCertsAsync.mockResolvedValue({ certs: { key: 'certificate' } });
  });

  afterEach(() => jest.restoreAllMocks());

  it('exchanges a serverAuthCode and returns verified Google user data', async () => {
    mockGetToken.mockResolvedValue({
      tokens: { id_token: 'exchanged-id-token' },
    });
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
        name: 'Google User',
        picture: 'https://example.com/pic.png',
        hd: 'example.com',
      }),
    });

    const result = await exchangeNativeGoogleAuthCode('auth-code');
    expect(result).toEqual({
      sub: 'google-sub-1',
      email: 'user@example.com',
      name: 'Google User',
      picture: 'https://example.com/pic.png',
      hd: 'example.com',
    });
    expect(mockGetToken).toHaveBeenCalledWith('auth-code');
    expect(mockGetFederatedSignonCertsAsync).toHaveBeenCalledTimes(1);
    expect(mockVerifySignedJwtWithCertsAsync).toHaveBeenCalledWith(
      'exchanged-id-token',
      { key: 'certificate' },
      ['web-client-id'],
      ['accounts.google.com', 'https://accounts.google.com']
    );
  });

  it('records the ID token the exchange returned', async () => {
    mockGetToken.mockResolvedValue({ tokens: { id_token: 'exchanged-id-token' } });
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });
    jest.mocked(redisClient.set).mockResolvedValue(null);

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(
      'Google ID token already used'
    );
    expect(redisClient.set).toHaveBeenCalledWith(
      `auth:google-signin-token:${createHash('sha256').update('exchanged-id-token').digest('hex')}`,
      '1',
      expect.objectContaining({ nx: true })
    );
  });

  it('throws NativeIdTokenError when getToken fails with a server response (replayed code)', async () => {
    const oauthError = Object.assign(new Error('invalid_grant'), {
      response: { data: { error: 'invalid_grant' } },
    });
    mockGetToken.mockRejectedValue(oauthError);

    await expect(exchangeNativeGoogleAuthCode('replayed-code')).rejects.toThrow(NativeIdTokenError);
    await expect(exchangeNativeGoogleAuthCode('replayed-code')).rejects.toThrow(
      'Google authorization code exchange failed'
    );
  });

  it('keeps token-exchange network failures retryable without exposing request details', async () => {
    mockGetToken.mockRejectedValue(new Error('network failed for web-client-secret'));

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toEqual(
      new Error('Google authorization code exchange unavailable')
    );
  });

  it('throws NativeIdTokenError when token response has no id_token', async () => {
    mockGetToken.mockResolvedValue({ tokens: {} });

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(NativeIdTokenError);
    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(
      'Google token response missing id_token'
    );
  });

  it('throws NativeIdTokenError when email_verified is false', async () => {
    mockGetToken.mockResolvedValue({ tokens: { id_token: 'exchanged-id-token' } });
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: false,
      }),
    });

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(NativeIdTokenError);
  });

  it('throws NativeIdTokenError when verifySignedJwtWithCertsAsync rejects (invalid token)', async () => {
    mockGetToken.mockResolvedValue({ tokens: { id_token: 'exchanged-id-token' } });
    // google-auth-library throws a plain Error (no .response) for JWT verify failures.
    mockVerifySignedJwtWithCertsAsync.mockRejectedValue(new Error('Wrong number of segments'));

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(NativeIdTokenError);
    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(
      'Google ID token verification failed after code exchange'
    );
  });

  it('propagates cert-fetch failures as 5xx (outside the token-verify try block)', async () => {
    const certError = new Error('Failed to retrieve verification certificates: network');
    mockGetFederatedSignonCertsAsync.mockRejectedValue(certError);

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toBe(certError);
    expect(mockGetToken).not.toHaveBeenCalled();
  });

  it('leaves the code unspent so a retry after the certificate fault succeeds', async () => {
    const certError = new Error('Failed to retrieve verification certificates: network');
    mockGetFederatedSignonCertsAsync.mockRejectedValueOnce(certError);
    mockGetToken.mockResolvedValue({ tokens: { id_token: 'exchanged-id-token' } });
    mockVerifySignedJwtWithCertsAsync.mockResolvedValue({
      getPayload: () => ({
        sub: 'google-sub-1',
        email: 'user@example.com',
        email_verified: true,
      }),
    });

    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toBe(certError);
    // The code is unspent, so the client's retry can redeem it after the
    // certificate fault clears instead of re-submitting a spent code (401).
    expect(mockGetToken).not.toHaveBeenCalled();

    const result = await exchangeNativeGoogleAuthCode('auth-code');

    expect(result).toEqual({ sub: 'google-sub-1', email: 'user@example.com' });
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockGetToken).toHaveBeenCalledWith('auth-code');
  });

  it('does not redeem the code when the selected Google credential is denied', async () => {
    const prior = globalThis.__kilocodeServerSecretRead;
    const denied = new Error('credential unavailable');
    const read = jest.fn().mockRejectedValue(denied);
    installServerSecretRead(read);
    try {
      await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toBe(denied);
      expect(read).toHaveBeenCalledWith('GOOGLE_CLIENT_SECRET', 'web-client-secret');
      expect(mockGetToken).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = prior;
    }
  });

  it('throws a plain Error when credentials are not configured', async () => {
    delete process.env.GOOGLE_CLIENT_SECRET;
    await expect(exchangeNativeGoogleAuthCode('auth-code')).rejects.toThrow(
      'GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET is not configured'
    );
  });
});

// C12: Configuration invariant — the server GOOGLE_CLIENT_ID must equal the mobile
// GOOGLE_WEB_CLIENT_ID for the serverAuthCode exchange to succeed.  The mobile test
// compares against the same expected value.
const EXPECTED_GOOGLE_WEB_CLIENT_ID = 'web-client-id';

describe('configuration invariants', () => {
  it('GOOGLE_CLIENT_ID equals the expected web client ID (must match mobile GOOGLE_WEB_CLIENT_ID)', () => {
    expect(GOOGLE_CLIENT_ID).toBe(EXPECTED_GOOGLE_WEB_CLIENT_ID);
  });

  it('GOOGLE_IOS_CLIENT_ID is distinct from GOOGLE_CLIENT_ID (they serve different audiences)', () => {
    expect(GOOGLE_CLIENT_ID).not.toBe(GOOGLE_IOS_CLIENT_ID);
  });
});
