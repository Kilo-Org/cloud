import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { EVENT_SERVICE_AUDIENCE, signKiloToken } from '@kilocode/worker-utils';
import { type KiloUserPepperResult } from '@kilocode/worker-utils/kilo-token-auth';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  FIXTURE_CLIENT,
  FIXTURE_REVOKED_SUBJECT,
  FIXTURE_SESSION,
  createUtsFixture,
  fixtureScopeRegistry,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import {
  AccountLookupTimeoutError,
  type AuthEnv,
  authenticateBearer,
  authenticateToken,
} from '../auth';
import {
  resetStsReadMarkerForTest,
  SECRET_UNAVAILABLE_EVENT,
  STS_SOURCE_READ_EVENT,
} from '../secrets';

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const currentPepperByUserId = new Map<string, KiloUserPepperResult>();

/** A fresh STS binding whose bundle serves `value` as NEXTAUTH_SECRET. */
function stsServing(value: string): BundleBinding {
  return {
    getBundle: async () => ({
      status: 'ok',
      workload: 'event-service',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value, version: 1 } },
      missing: [],
    }),
  };
}

const STS_DENIED = {
  getBundle: async () => ({ status: 'denied', reason: 'unknown_workload' }) as const,
} satisfies BundleBinding;

/**
 * Production as deployed: the bundle serves the signer, and the Secrets Store binding stays bound
 * with another value, so a fallback to it would refuse every valid token.
 */
function makeEnv(): AuthEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsServing(TEST_JWT_SECRET),
    NEXTAUTH_SECRET: { get: async () => 'legacy-signer-production-never-reads' },
    HYPERDRIVE: { connectionString: 'postgres://test' },
    WORKER_ENV: 'production',
  };
}

async function getUserPepper(
  _connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  return currentPepperByUserId.has(userId) ? currentPepperByUserId.get(userId)! : undefined;
}

function authenticateTestToken(token: string | null) {
  return authenticateToken(token, makeEnv(), { getUserPepper });
}

function signEventServiceToken(params: { pepper?: string | null; env?: string } = {}) {
  return signKiloToken({
    userId: 'user-xyz-789',
    pepper: params.pepper,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: params.env,
    audience: EVENT_SERVICE_AUDIENCE,
  });
}

async function signWithAudience(aud: unknown): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  const json = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${json({ alg: 'HS256', typ: 'JWT' })}.${json({
    version: 3,
    kiloUserId: 'user-xyz-789',
    apiTokenPepper: 'pepper-current',
    env: 'production',
    aud,
    iat: now,
    exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(TEST_JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return `${input}.${encode(new Uint8Array(signature))}`;
}

describe('authenticateToken', () => {
  beforeEach(() => {
    currentPepperByUserId.clear();
    currentPepperByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  it('re-reads the signer for a rotated bundle instead of pinning the first value', async () => {
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });
    await expect(authenticateTestToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });

    // The bundle rotates: the same token no longer verifies, so no isolate-lifetime cache may
    // keep serving the first value.
    const rotated = {
      ...makeEnv(),
      STS: stsServing('rotated-secret-that-is-long-enough-for-hs256'),
    };
    await expect(authenticateToken(token, rotated, { getUserPepper })).resolves.toBeNull();
  });

  it('authenticates a legacy one-hour kilo-chat token without an audience', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      extra: { tokenSource: 'kilo-chat' },
    });

    await expect(authenticateTestToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('authenticates a valid JWT from another token source', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      extra: { tokenSource: 'cloud-agent' },
    });

    await expect(authenticateTestToken(token)).resolves.toEqual({
      userId: 'user-xyz-789',
    });
  });

  it('authenticates event-service audience claims as strings and arrays', async () => {
    const arrayAudienceToken = await signWithAudience(['another-service', EVENT_SERVICE_AUDIENCE]);
    const stringAudienceToken = await signEventServiceToken({
      pepper: 'pepper-current',
      env: 'production',
    });

    await expect(authenticateTestToken(stringAudienceToken.token)).resolves.toEqual({
      userId: 'user-xyz-789',
    });
    await expect(authenticateTestToken(arrayAudienceToken)).resolves.toEqual({
      userId: 'user-xyz-789',
    });
  });

  it('rejects wrong or malformed event-service audiences before pepper lookup', async () => {
    const malformedAudienceToken = await signWithAudience([
      EVENT_SERVICE_AUDIENCE,
      EVENT_SERVICE_AUDIENCE,
    ]);
    const wrongAudienceToken = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'another-service',
    });
    let lookupCount = 0;
    const lookup = async (...args: Parameters<typeof getUserPepper>) => {
      lookupCount++;
      return getUserPepper(...args);
    };

    await expect(
      authenticateToken(wrongAudienceToken.token, makeEnv(), { getUserPepper: lookup })
    ).resolves.toBeNull();
    await expect(
      authenticateToken(malformedAudienceToken, makeEnv(), { getUserPepper: lookup })
    ).resolves.toBeNull();
    expect(lookupCount).toBe(0);
  });

  it('rejects a valid kilo-chat JWT with a stale pepper', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-stale',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      extra: { tokenSource: 'kilo-chat' },
    });

    await expect(authenticateTestToken(token)).resolves.toBeNull();
  });

  it('rejects a valid kilo-chat JWT minted for a different environment', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'development',
      extra: { tokenSource: 'kilo-chat' },
    });

    await expect(authenticateTestToken(token)).resolves.toBeNull();
  });

  it('rejects event-service tokens with missing or mismatched environments', async () => {
    const [missingEnvironment, mismatchedEnvironment] = await Promise.all([
      signEventServiceToken({ pepper: 'pepper-current' }),
      signEventServiceToken({ pepper: 'pepper-current', env: 'development' }),
    ]);

    await expect(authenticateTestToken(missingEnvironment.token)).resolves.toBeNull();
    await expect(authenticateTestToken(mismatchedEnvironment.token)).resolves.toBeNull();
  });

  it('rejects a token for a blocked user even when pepper matches', async () => {
    currentPepperByUserId.set('user-xyz-789', {
      pepper: 'pepper-current',
      blocked: true,
    });
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      extra: { tokenSource: 'kilo-chat' },
    });

    await expect(authenticateTestToken(token)).resolves.toBeNull();
  });

  it('rejects missing users, stale peppers, and a null pepper against a stored pepper', async () => {
    const [stalePepper, nullPepper] = await Promise.all([
      signEventServiceToken({ pepper: 'pepper-stale', env: 'production' }),
      signEventServiceToken({ pepper: null, env: 'production' }),
    ]);

    await expect(authenticateTestToken(stalePepper.token)).resolves.toBeNull();
    await expect(authenticateTestToken(nullPepper.token)).resolves.toBeNull();
    const validToken = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });
    await expect(authenticateTestToken(validToken.token)).resolves.toEqual({
      userId: 'user-xyz-789',
    });
    currentPepperByUserId.clear();
    const lookup = vi.fn(getUserPepper);
    await expect(
      authenticateToken(validToken.token, makeEnv(), { getUserPepper: lookup })
    ).resolves.toBeNull();
    expect(lookup).toHaveBeenCalledWith('postgres://test', 'user-xyz-789');
  });

  it('rejects absent and explicit null peppers for a user with a current pepper', async () => {
    const absentPepper = await signEventServiceToken({ env: 'production' });
    const nullPepper = await signEventServiceToken({ pepper: null, env: 'production' });

    await expect(authenticateTestToken(absentPepper.token)).resolves.toBeNull();
    await expect(authenticateTestToken(nullPepper.token)).resolves.toBeNull();
  });

  it('propagates secret and pepper lookup failures', async () => {
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });

    await expect(
      authenticateToken(token, { ...makeEnv(), STS: STS_DENIED }, { getUserPepper })
    ).rejects.toBeInstanceOf(SecretUnavailableError);
    await expect(
      authenticateToken(token, makeEnv(), {
        getUserPepper: async () => Promise.reject(new Error('lookup unavailable')),
      })
    ).rejects.toThrow('lookup unavailable');
  });

  it('accepts a token whose device session is active and returns the session id', async () => {
    const deviceSessionId = '11111111-1111-4111-8111-111111111111';
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: EVENT_SERVICE_AUDIENCE,
      extra: { deviceSessionId },
    });
    const lookup = vi.fn(async () => true);

    await expect(
      authenticateToken(token, makeEnv(), { getUserPepper, getActiveDeviceSession: lookup })
    ).resolves.toEqual({ userId: 'user-xyz-789', deviceSessionId });
    expect(lookup).toHaveBeenCalledWith('postgres://test', deviceSessionId, 'user-xyz-789');
  });

  it('rejects a token whose device session is no longer active', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: EVENT_SERVICE_AUDIENCE,
      extra: { deviceSessionId: '11111111-1111-4111-8111-111111111111' },
    });

    await expect(
      authenticateToken(token, makeEnv(), {
        getUserPepper,
        getActiveDeviceSession: async () => false,
      })
    ).resolves.toBeNull();
  });

  it('propagates a device-session lookup failure', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: EVENT_SERVICE_AUDIENCE,
      extra: { deviceSessionId: '11111111-1111-4111-8111-111111111111' },
    });

    await expect(
      authenticateToken(token, makeEnv(), {
        getUserPepper,
        getActiveDeviceSession: async () => Promise.reject(new Error('lookup unavailable')),
      })
    ).rejects.toThrow('Device session check failed');
  });
});

describe('authenticateBearer', () => {
  const SUBSCRIBE = 'event-service:events.subscribe';
  const gate = createUtsUserGate({
    audience: EVENT_SERVICE_AUDIENCE,
    resourceOriginOf: () => 'https://events.kiloapps.io',
    routes: { connectTicket: { scope: SUBSCRIBE, requiresSession: true, org: 'forbidden' } },
    scopeRegistry: fixtureScopeRegistry({ [SUBSCRIBE]: { allowedClients: [FIXTURE_CLIENT] } }),
  });
  // The generated Env types WORKER_ENV as "production", so this suite verifies production tokens.
  const fixture = createUtsFixture('production');

  beforeEach(() => {
    currentPepperByUserId.clear();
    currentPepperByUserId.set('user-uts-1', { pepper: null, blocked: false });
    currentPepperByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function authenticate(token: string | null, lookup: typeof getUserPepper = getUserPepper) {
    const { feed } = await fixture;
    const pending: Promise<unknown>[] = [];
    const result = await authenticateBearer(
      token,
      { ...makeEnv(), UTS_FEED: feed },
      { getUserPepper: lookup, gate, ctx: { waitUntil: promise => void pending.push(promise) } }
    );
    await Promise.allSettled(pending);
    return result;
  }

  const mint = async (claims: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({
      aud: EVENT_SERVICE_AUDIENCE,
      scope: SUBSCRIBE,
      sub: 'user-uts-1',
      ...claims,
    });

  it('admits a UTS token for the subscribe scope with its session metadata', async () => {
    const result = await authenticate(await mint({ sid: FIXTURE_SESSION }));
    expect(result).toMatchObject({ outcome: 'user', userId: 'user-uts-1' });
    if (result.outcome !== 'user') throw new Error('expected a user result');
    expect(result.utsSession).toMatchObject({
      sub: 'user-uts-1',
      sid: FIXTURE_SESSION,
    });
    expect(result.utsSession?.expiresAt).toBeGreaterThan(result.utsSession?.issuedAt ?? 0);
    expect(result.utsSession?.kid).toMatch(/^uts-token-/);
  });

  it('keeps the legacy token on the legacy path', async () => {
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });
    await expect(authenticate(token)).resolves.toEqual({
      outcome: 'user',
      userId: 'user-xyz-789',
    });
  });

  it('refuses a token for another audience with 403 insufficient_scope and reads no account', async () => {
    const lookup = vi.fn(getUserPepper);
    const result = await authenticate(await mint({ aud: 'kilo-chat' }), lookup);
    expect(result.outcome === 'refused' && result.response.status).toBe(403);
    expect(
      result.outcome === 'refused' && result.response.headers.get('www-authenticate')
    ).toContain(`error="insufficient_scope", scope="${SUBSCRIBE}"`);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['an organization-bound token', { org: 'org-1' }, 403],
    ['another scope', { scope: 'event-service:events.publish' }, 403],
    ['a revoked subject', { sub: FIXTURE_REVOKED_SUBJECT }, 401],
    ['an expired token', { iat: 1_000, exp: 1_600 }, 401],
    ['a token for another environment', { env: 'development' }, 401],
    ['an STS issuer', { iss: 'https://sts.kilo-sts.dev' }, 401],
    ['a delegated actor', { act: { sub: 'fixture-actor' } }, 403],
    ['a token without a session', { sid: undefined }, 401],
  ])('refuses %s with the verifier response', async (_name, claims, status) => {
    const lookup = vi.fn(getUserPepper);
    const result = await authenticate(await mint(claims), lookup);
    expect(result.outcome === 'refused' && result.response.status).toBe(status);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses a bad signature from a known key without reading the account', async () => {
    const lookup = vi.fn(getUserPepper);
    const valid = await mint();
    await expect(authenticate(valid)).resolves.toMatchObject({
      outcome: 'user',
      userId: 'user-uts-1',
    });
    const signatureStart = valid.lastIndexOf('.') + 1;
    const replacement = valid[signatureStart] === 'A' ? 'B' : 'A';
    const token = valid.slice(0, signatureStart) + replacement + valid.slice(signatureStart + 1);
    const result = await authenticate(token, lookup);
    expect(result.outcome === 'refused' && result.response.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses a PAT without reading the account', async () => {
    const lookup = vi.fn(getUserPepper);
    const result = await authenticate(`kilo_pat_${'A'.repeat(49)}`, lookup);
    expect(result.outcome === 'refused' && result.response.status).toBe(401);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('runs an async beforeAccountLookup after legacy verification and before the lookup', async () => {
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });
    const { feed } = await fixture;
    const lookup = vi.fn(getUserPepper);
    const beforeAccountLookup = vi.fn(async () => false);
    const result = await authenticateBearer(
      token,
      { ...makeEnv(), UTS_FEED: feed },
      {
        getUserPepper: lookup,
        gate,
        beforeAccountLookup,
        ctx: { waitUntil: () => undefined },
      }
    );
    expect(result).toEqual({ outcome: 'rate_limited' });
    expect(beforeAccountLookup).toHaveBeenCalledExactlyOnceWith('user-xyz-789');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('runs an async beforeAccountLookup after UTS verification and before the lookup', async () => {
    const { feed } = await fixture;
    const lookup = vi.fn(getUserPepper);
    const beforeAccountLookup = vi.fn(async () => false);
    const result = await authenticateBearer(
      await mint(),
      { ...makeEnv(), UTS_FEED: feed },
      {
        getUserPepper: lookup,
        gate,
        beforeAccountLookup,
        ctx: { waitUntil: () => undefined },
      }
    );
    expect(result).toEqual({ outcome: 'rate_limited' });
    expect(beforeAccountLookup).toHaveBeenCalledExactlyOnceWith('user-uts-1');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('propagates beforeAccountLookup failures on the UTS path instead of answering 503', async () => {
    const { feed } = await fixture;
    const lookup = vi.fn(getUserPepper);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        authenticateBearer(
          await mint(),
          { ...makeEnv(), UTS_FEED: feed },
          {
            getUserPepper: lookup,
            gate,
            beforeAccountLookup: async () => {
              throw new Error('limiter unavailable');
            },
            ctx: { waitUntil: () => undefined },
          }
        )
      ).rejects.toThrow('limiter unavailable');
      expect(lookup).not.toHaveBeenCalled();
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('account_check_failed');
    } finally {
      errorLog.mockRestore();
    }
  });

  it('refuses an already expired verified UTS decision before beforeAccountLookup or account lookup', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expiredGate = {
      decide: async () => ({
        kind: 'uts',
        caller: {
          userId: 'user-uts-1',
          clientId: FIXTURE_CLIENT,
          org: null,
          sessionId: FIXTURE_SESSION,
        },
        claims: { sub: 'user-uts-1', iat: now - 600, exp: now - 1 },
      }),
    } as unknown as typeof gate;
    const lookup = vi.fn(getUserPepper);
    const beforeAccountLookup = vi.fn(async () => true);
    const result = await authenticateBearer('opaque-uts-token', makeEnv(), {
      getUserPepper: lookup,
      gate: expiredGate,
      beforeAccountLookup,
      ctx: { waitUntil: () => undefined },
    });
    expect(result).toEqual({ outcome: 'unauthorized' });
    expect(beforeAccountLookup).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses an account the database no longer has or marks blocked', async () => {
    currentPepperByUserId.delete('user-uts-1');
    await expect(authenticate(await mint())).resolves.toEqual({ outcome: 'unauthorized' });
    currentPepperByUserId.set('user-uts-1', { pepper: null, blocked: true });
    await expect(authenticate(await mint())).resolves.toEqual({ outcome: 'unauthorized' });
  });

  it('answers 503 with Retry-After when the account check fails', async () => {
    const result = await authenticate(await mint(), async () =>
      Promise.reject(new Error('lookup unavailable'))
    );
    expect(result.outcome === 'refused' && result.response.status).toBe(503);
    expect(result.outcome === 'refused' && result.response.headers.get('retry-after')).toBe('5');
  });

  it.each<[string, unknown, string, string | undefined]>([
    [
      'a generic database failure',
      new Error('connection failed for user-uts-1'),
      'Error',
      undefined,
    ],
    [
      'an account query timeout',
      new AccountLookupTimeoutError('account_query_timeout'),
      'AccountLookupTimeoutError',
      'account_query_timeout',
    ],
    [
      'an account connect timeout',
      Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'ETIMEDOUT' }),
      'Error',
      'account_connect_timeout',
    ],
  ])(
    'logs bounded structured attribution for %s and keeps the 503 response',
    async (_name, failure, errorClass, reason) => {
      const token = await mint();
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const result = await authenticate(token, async () => Promise.reject(failure));
        expect(result.outcome === 'refused' && result.response.status).toBe(503);
        expect(result.outcome === 'refused' && result.response.headers.get('retry-after')).toBe(
          '5'
        );
        expect(result.outcome === 'refused' && result.response.headers.get('cache-control')).toBe(
          'no-store'
        );
        expect(errorLog.mock.calls).toHaveLength(1);
        const line = JSON.parse(errorLog.mock.calls[0]![0] as string) as Record<string, unknown>;
        expect(line).toEqual({
          event: 'account_check_failed',
          receiver: 'event-service',
          stage: 'uts_account',
          errorClass,
          ...(reason !== undefined ? { reason } : {}),
        });
        expect(JSON.stringify(line)).not.toContain('connection failed');
        expect(JSON.stringify(line)).not.toContain('user-uts-1');
        expect(JSON.stringify(line)).not.toContain(token);
      } finally {
        errorLog.mockRestore();
      }
    }
  );

  it('observes verified UTS and legacy bearers and emits nothing for invalid legacy bearers', async () => {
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
      const { token: stale } = await signEventServiceToken({
        pepper: 'pepper-stale',
        env: 'production',
      });
      await expect(authenticate(stale)).resolves.toEqual({ outcome: 'unauthorized' });
      expect(observed()).toEqual([]);

      await expect(authenticate(await mint({ sid: FIXTURE_SESSION }))).resolves.toMatchObject({
        outcome: 'user',
        userId: 'user-uts-1',
      });
      const { token: legacy } = await signEventServiceToken({
        pepper: 'pepper-current',
        env: 'production',
      });
      await expect(authenticate(legacy)).resolves.toEqual({
        outcome: 'user',
        userId: 'user-xyz-789',
      });
      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'event-service',
          route: 'events.subscribe',
          kind: 'uts',
          count: 1,
        }),
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'event-service',
          route: 'events.subscribe',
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

describe('authenticateToken signer-read labels', () => {
  const labels = {
    route: 'connect_ticket',
    secret: 'NEXTAUTH_SECRET',
    source: 'sts',
  } as const;

  function captureLabels() {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return {
      unavailable: () =>
        error.mock.calls.filter(call => call[0] === SECRET_UNAVAILABLE_EVENT).map(call => call[1]),
      markers: () => log.mock.calls.filter(call => call[0] === STS_SOURCE_READ_EVENT),
      count: () => log.mock.calls.length + warn.mock.calls.length + error.mock.calls.length,
      text: () => JSON.stringify([log.mock.calls, warn.mock.calls, error.mock.calls]),
    };
  }

  beforeEach(() => {
    resetStsReadMarkerForTest();
    currentPepperByUserId.clear();
    currentPepperByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs only the source marker for a missing, refused or accepted bearer', async () => {
    const logs = captureLabels();
    const [stale, current] = await Promise.all([
      signEventServiceToken({ pepper: 'pepper-stale', env: 'production' }),
      signEventServiceToken({ pepper: 'pepper-current', env: 'production' }),
    ]);

    await expect(authenticateTestToken(null)).resolves.toBeNull();
    await expect(authenticateTestToken(stale.token)).resolves.toBeNull();
    await expect(authenticateTestToken(current.token)).resolves.toEqual({
      userId: 'user-xyz-789',
    });

    expect(logs.markers()).toEqual([[STS_SOURCE_READ_EVENT, { source: 'sts' }]]);
    expect(logs.count()).toBe(1);
    expect(logs.text()).not.toContain(TEST_JWT_SECRET);
  });

  it.each<[string, Partial<AuthEnv>, string | RegExp]>([
    ['binding_missing', { STS: undefined }, /STS service binding is missing/],
    [
      'empty',
      { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: stsServing('') },
      /not configured/,
    ],
  ])('labels a %s signer read and keeps its error', async (reason, override, error) => {
    const logs = captureLabels();
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });

    await expect(
      authenticateToken(token, { ...makeEnv(), ...override }, { getUserPepper })
    ).rejects.toThrow(error);

    expect(logs.unavailable()).toEqual([{ ...labels, reason }]);
    expect(logs.count()).toBe(1);
    expect(logs.text()).not.toContain(TEST_JWT_SECRET);
    expect(logs.text()).not.toContain(token);
  });

  it('labels an STS denial with the client reason and never reads the legacy binding', async () => {
    const logs = captureLabels();
    const get = vi.fn(async () => TEST_JWT_SECRET);
    const { token } = await signEventServiceToken({ pepper: 'pepper-current', env: 'production' });

    await expect(
      authenticateToken(
        token,
        { ...makeEnv(), STS: STS_DENIED, NEXTAUTH_SECRET: { get } },
        { getUserPepper }
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);

    expect(get).not.toHaveBeenCalled();
    expect(logs.unavailable()).toEqual([{ ...labels, reason: 'denied' }]);
  });
});
