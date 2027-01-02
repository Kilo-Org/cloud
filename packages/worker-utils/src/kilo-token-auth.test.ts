import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SignJWT } from 'jose';
import { getWorkerDb } from '@kilocode/db/client';

import { clearSecretCacheForTest } from './cached-secret';
import { KILO_TOKEN_MAX_LIFETIME_SECONDS, signKiloToken } from './kilo-token';
import { DeviceSessionLookupError } from './device-session-auth';
import {
  findKiloUserPepper,
  findKiloUserPepperWithDeviceSession,
  verifyKiloBearerAgainstCurrentPepper,
  verifyKiloBearerOrInternalAssertionAgainstCurrentPepper,
  type KiloUserPepperResult,
} from './kilo-token-auth';
import { signModernKiloToken } from './kilo-token-policy';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';

describe('findKiloUserPepper', () => {
  beforeEach(() => {
    vi.mocked(getWorkerDb).mockReset();
  });

  function fakeDb(rows: unknown[] | Error) {
    const limit = vi.fn(async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    });
    const select = vi.fn(() => ({
      from: () => ({ where: () => ({ limit }) }),
    }));
    return { db: { select }, limit };
  }

  it('bounds connection and query time for the account lookup', async () => {
    const { db } = fakeDb([
      { api_token_pepper: 'pepper-current', blocked_at: null, blocked_reason: null },
    ]);
    vi.mocked(getWorkerDb).mockReturnValue(db as unknown as ReturnType<typeof getWorkerDb>);

    await expect(findKiloUserPepper('fixture-connection', 'fixture-user')).resolves.toEqual({
      pepper: 'pepper-current',
      blocked: false,
    });
    expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith('fixture-connection', {
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
  });

  it.each([
    ['blocked_at', { blocked_at: new Date(), blocked_reason: null }],
    ['blocked_reason', { blocked_at: null, blocked_reason: 'fixture block' }],
  ])('reports an account blocked by %s alone', async (_column, row) => {
    const { db } = fakeDb([{ api_token_pepper: 'pepper-current', ...row }]);
    vi.mocked(getWorkerDb).mockReturnValue(db as unknown as ReturnType<typeof getWorkerDb>);

    await expect(findKiloUserPepper('fixture-connection', 'fixture-user')).resolves.toEqual({
      pepper: 'pepper-current',
      blocked: true,
    });
  });
});

describe('findKiloUserPepperWithDeviceSession', () => {
  const dialect = new PgDialect();
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.mocked(getWorkerDb).mockReset();
  });

  function fakeDb(rows: unknown[] | Error) {
    const limit = vi.fn(async () => {
      if (rows instanceof Error) throw rows;
      return rows;
    });
    const select = vi.fn((_fields: Record<string, unknown>) => ({
      from: () => ({ where: () => ({ limit }) }),
    }));
    return { db: { select }, select, limit };
  }

  it('reads the account and live device session in one query on one connection', async () => {
    const { db, select, limit } = fakeDb([
      {
        api_token_pepper: 'pepper-current',
        blocked_at: null,
        blocked_reason: null,
        device_session_active: true,
        checked_at: new Date(),
      },
    ]);
    vi.mocked(getWorkerDb).mockReturnValue(db as unknown as ReturnType<typeof getWorkerDb>);

    await expect(
      findKiloUserPepperWithDeviceSession('fixture-connection', 'fixture-user', deviceSessionId)
    ).resolves.toEqual({
      pepper: 'pepper-current',
      blocked: false,
      deviceSessionActive: true,
    });
    expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith('fixture-connection', {
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(limit).toHaveBeenCalledTimes(1);

    const fields = select.mock.calls[0]![0];
    const exists = dialect.sqlToQuery(fields.device_session_active as SQL);
    expect(exists.sql).toContain('EXISTS (SELECT 1 FROM "device_sessions"');
    expect(exists.sql).toContain('"device_sessions"."revoked_at" IS NULL');
    expect(exists.params).toContain('fixture-user');
    expect(dialect.sqlToQuery(fields.checked_at as SQL).sql).toBe('NOW()');
  });

  it('reports a missing user as undefined and a blocked account as blocked', async () => {
    const missing = fakeDb([]);
    vi.mocked(getWorkerDb).mockReturnValueOnce(
      missing.db as unknown as ReturnType<typeof getWorkerDb>
    );
    await expect(
      findKiloUserPepperWithDeviceSession('fixture-connection', 'fixture-user', deviceSessionId)
    ).resolves.toBeUndefined();

    const blocked = fakeDb([
      {
        api_token_pepper: null,
        blocked_at: new Date(),
        blocked_reason: 'fixture block',
        device_session_active: false,
        checked_at: new Date(),
      },
    ]);
    vi.mocked(getWorkerDb).mockReturnValueOnce(
      blocked.db as unknown as ReturnType<typeof getWorkerDb>
    );
    await expect(
      findKiloUserPepperWithDeviceSession('fixture-connection', 'fixture-user', deviceSessionId)
    ).resolves.toEqual({ pepper: null, blocked: true, deviceSessionActive: false });
  });

  it('scrubs lookup failures without SQL parameters or the original cause', async () => {
    const { db } = fakeDb(new Error('connection postgres://secret failed'));
    vi.mocked(getWorkerDb).mockReturnValue(db as unknown as ReturnType<typeof getWorkerDb>);

    const error = await findKiloUserPepperWithDeviceSession(
      'fixture-connection',
      'fixture-user',
      deviceSessionId
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DeviceSessionLookupError);
    expect((error as Error).message).toBe('Device session lookup unavailable');
    expect((error as Error).cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain('secret');
  });
});

const userResultByUserId = new Map<string, KiloUserPepperResult>();

async function getUserPepper(
  _connectionString: string,
  userId: string
): Promise<KiloUserPepperResult | null | undefined> {
  return userResultByUserId.has(userId) ? userResultByUserId.get(userId)! : undefined;
}

async function signToken(params: {
  pepper: string | null;
  tokenSource: 'kilo-chat' | 'cloud-agent';
}) {
  return signKiloToken({
    userId: 'user-xyz-789',
    pepper: params.pepper,
    secret: TEST_JWT_SECRET,
    expiresInSeconds: 3600,
    env: 'production',
    extra: { tokenSource: params.tokenSource },
  });
}

function verifyToken(token: string | null) {
  return verifyKiloBearerAgainstCurrentPepper({
    token,
    nextAuthSecret: { get: async () => TEST_JWT_SECRET },
    workerEnv: 'production',
    connectionString: 'postgres://test',
    getUserPepper,
  });
}

describe('verifyKiloBearerAgainstCurrentPepper', () => {
  beforeEach(() => {
    clearSecretCacheForTest();
    userResultByUserId.clear();
    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  it('accepts a token with the current user pepper', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('accepts valid tokens from any token source', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'cloud-agent' });

    await expect(verifyToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('propagates a pepper-lookup failure instead of reporting an invalid token', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async () => {
          throw new Error('connection refused');
        },
      })
    ).rejects.toThrow('connection refused');
  });

  it('propagates a secret-store failure instead of reporting an invalid token', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: {
          get: async () => {
            throw new Error('secrets store unavailable');
          },
        },
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper,
      })
    ).rejects.toThrow('secrets store unavailable');
  });

  it('rejects tokens for missing users', async () => {
    userResultByUserId.clear();
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('rejects tokens when getUserPepper returns null', async () => {
    userResultByUserId.clear();
    // Simulate a custom getUserPepper that returns null instead of undefined
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token: await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' }).then(
          ({ token }) => token
        ),
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async () => null,
      })
    ).resolves.toBeNull();
  });

  it('rejects tokens with stale peppers', async () => {
    const { token } = await signToken({ pepper: 'pepper-stale', tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('rejects a user token with a null pepper when the stored pepper is non-null', async () => {
    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
    const { token } = await signToken({ pepper: null, tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('revokes a leaked user token when the pepper rotates from null to a value', async () => {
    userResultByUserId.set('user-xyz-789', { pepper: null, blocked: false });
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: null,
      secret: TEST_JWT_SECRET,
      expiresInSeconds: KILO_TOKEN_MAX_LIFETIME_SECONDS,
      env: 'production',
    });
    await expect(verifyToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });

    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-rotated', blocked: false });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('rejects tokens for a blocked account when the pepper also matches', async () => {
    userResultByUserId.set('user-xyz-789', {
      pepper: 'pepper-current',
      blocked: true,
    });
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('rejects tokens for blocked users even when the stored pepper is null', async () => {
    userResultByUserId.set('user-xyz-789', {
      pepper: null,
      blocked: true,
    });
    const { token } = await signToken({ pepper: null, tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toBeNull();
  });

  it('accepts tokens for an unblocked account when the pepper matches', async () => {
    // Explicitly confirm the unblocked flag plus a matching pepper passes.
    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(verifyToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('succeeds when a token with env is verified without workerEnv', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        connectionString: 'postgres://test',
        getUserPepper,
      })
    ).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('fails when token env does not match a provided workerEnv', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        workerEnv: 'development',
        connectionString: 'postgres://test',
        getUserPepper,
      })
    ).resolves.toBeNull();
  });

  it('uses the existing verifier strictly by default before account lookup', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'resource-audience',
    });
    let lookupCount = 0;

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: TEST_JWT_SECRET,
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async (...args) => {
          lookupCount++;
          return getUserPepper(...args);
        },
      })
    ).resolves.toBeNull();
    expect(lookupCount).toBe(0);
  });

  it('dispatches the existing verifier audience option for string and array claims', async () => {
    const now = Math.floor(Date.now() / 1000);
    const arrayAudienceToken = await new SignJWT({
      version: 3,
      kiloUserId: 'user-xyz-789',
      apiTokenPepper: 'pepper-current',
      env: 'production',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience(['other-resource', 'resource-audience'])
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(new TextEncoder().encode(TEST_JWT_SECRET));
    const matchingString = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'resource-audience',
    });
    const absentAudience = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });
    const mismatchedAudience = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'other-resource',
    });
    const params = {
      nextAuthSecret: TEST_JWT_SECRET,
      workerEnv: 'production',
      connectionString: 'postgres://test',
      audience: 'resource-audience',
    } as const;

    for (const testCase of [
      { token: matchingString.token, result: { userId: 'user-xyz-789' } },
      { token: arrayAudienceToken, result: { userId: 'user-xyz-789' } },
      { token: absentAudience.token, result: null },
      { token: mismatchedAudience.token, result: null },
    ]) {
      let lookupCount = 0;
      await expect(
        verifyKiloBearerAgainstCurrentPepper({
          ...params,
          token: testCase.token,
          getUserPepper: async (...args) => {
            lookupCount++;
            return getUserPepper(...args);
          },
        })
      ).resolves.toEqual(testCase.result);
      expect(lookupCount).toBe(testCase.result === null ? 0 : 1);
    }
  });

  it('applies required and legacy resource audience policies before account lookup', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });
    const params = {
      token,
      nextAuthSecret: TEST_JWT_SECRET,
      workerEnv: 'production',
      connectionString: 'postgres://test',
    };

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        ...params,
        getUserPepper,
        resourceAudience: { audience: 'resource-audience', mode: 'allow-legacy' },
      })
    ).resolves.toEqual({ userId: 'user-xyz-789' });
    let lookupCount = 0;
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        ...params,
        getUserPepper: async (...args) => {
          lookupCount++;
          return getUserPepper(...args);
        },
        resourceAudience: { audience: 'resource-audience', mode: 'required' },
      })
    ).resolves.toBeNull();
    expect(lookupCount).toBe(0);
  });

  it('requires a current resource-token pepper claim against a non-null stored pepper', async () => {
    const tokens = await Promise.all([
      signKiloToken({
        userId: 'user-xyz-789',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        env: 'production',
        audience: 'resource-audience',
      }),
      signKiloToken({
        userId: 'user-xyz-789',
        pepper: null,
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        env: 'production',
        audience: 'resource-audience',
      }),
      signKiloToken({
        userId: 'user-xyz-789',
        pepper: 'pepper-stale',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        env: 'production',
        audience: 'resource-audience',
      }),
      signKiloToken({
        userId: 'user-xyz-789',
        pepper: 'pepper-current',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        env: 'production',
        audience: 'resource-audience',
      }),
    ]);
    const params = {
      nextAuthSecret: TEST_JWT_SECRET,
      workerEnv: 'production',
      connectionString: 'postgres://test',
      getUserPepper,
      resourceAudience: { audience: 'resource-audience', mode: 'required' } as const,
    };

    for (const [token, result] of [
      [tokens[0]!.token, null],
      [tokens[1]!.token, null],
      [tokens[2]!.token, null],
      [tokens[3]!.token, { userId: 'user-xyz-789' }],
    ] as const) {
      await expect(verifyKiloBearerAgainstCurrentPepper({ ...params, token })).resolves.toEqual(
        result
      );
    }
  });

  it('denies missing and blocked resource-token accounts and never bypasses pepper checks', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-stale',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'resource-audience',
    });
    const params = {
      token,
      nextAuthSecret: TEST_JWT_SECRET,
      workerEnv: 'production',
      connectionString: 'postgres://test',
      resourceAudience: { audience: 'resource-audience', mode: 'required' } as const,
    };

    userResultByUserId.clear();
    await expect(
      verifyKiloBearerAgainstCurrentPepper({ ...params, getUserPepper })
    ).resolves.toBeNull();
    userResultByUserId.set('user-xyz-789', {
      pepper: 'pepper-current',
      blocked: true,
    });
    await expect(
      verifyKiloBearerAgainstCurrentPepper({ ...params, getUserPepper, allowBlocked: true })
    ).resolves.toBeNull();
    await expect(
      verifyKiloBearerAgainstCurrentPepper({ ...params, getUserPepper })
    ).resolves.toBeNull();
  });

  it('denies resource tokens with missing or mismatched env values when workerEnv is set', async () => {
    const tokens = await Promise.all([
      signKiloToken({
        userId: 'user-xyz-789',
        pepper: 'pepper-current',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        audience: 'resource-audience',
      }),
      signKiloToken({
        userId: 'user-xyz-789',
        pepper: 'pepper-current',
        secret: TEST_JWT_SECRET,
        expiresInSeconds: 3600,
        env: 'development',
        audience: 'resource-audience',
      }),
    ]);
    for (const { token } of tokens) {
      await expect(
        verifyKiloBearerAgainstCurrentPepper({
          token,
          nextAuthSecret: TEST_JWT_SECRET,
          workerEnv: 'production',
          connectionString: 'postgres://test',
          getUserPepper,
          resourceAudience: { audience: 'resource-audience', mode: 'required' },
        })
      ).resolves.toBeNull();
    }
  });

  it('propagates resource secret-provider failures without an account lookup', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'resource-audience',
    });
    let lookupCount = 0;

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => Promise.reject(new Error('secrets store unavailable')) },
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async (...args) => {
          lookupCount++;
          return getUserPepper(...args);
        },
        resourceAudience: { audience: 'resource-audience', mode: 'required' },
      })
    ).rejects.toThrow('secrets store unavailable');
    expect(lookupCount).toBe(0);
  });

  it('propagates account lookup failures after resource verification', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      audience: 'resource-audience',
    });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
        getUserPepper: async () => Promise.reject(new Error('connection refused')),
        resourceAudience: { audience: 'resource-audience', mode: 'required' },
      })
    ).rejects.toThrow('connection refused');
  });

  it('runs the pre-lookup payload predicate before account lookups and reports refusal', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });
    let lookupCount = 0;
    const refusals: string[] = [];
    const allowVerifiedPayload = vi.fn(() => false);

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: TEST_JWT_SECRET,
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async (...args) => {
          lookupCount++;
          return getUserPepper(...args);
        },
        allowVerifiedPayload,
        onRefusal: reason => refusals.push(reason),
      })
    ).resolves.toBeNull();
    expect(allowVerifiedPayload).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kiloUserId: 'user-xyz-789', env: 'production' })
    );
    expect(lookupCount).toBe(0);
    expect(refusals).toEqual(['payload_refused']);
  });

  it('awaits an async pre-lookup admission predicate before account lookups and reports refusal', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });
    let lookupCount = 0;
    const refusals: string[] = [];
    const allowVerifiedPayload = vi.fn(async () => false);

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: TEST_JWT_SECRET,
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper: async (...args) => {
          lookupCount++;
          return getUserPepper(...args);
        },
        allowVerifiedPayload,
        onRefusal: reason => refusals.push(reason),
      })
    ).resolves.toBeNull();
    expect(allowVerifiedPayload).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kiloUserId: 'user-xyz-789', env: 'production' })
    );
    expect(lookupCount).toBe(0);
    expect(refusals).toEqual(['payload_refused']);
  });

  it('forwards verified organizationId and cloudAgentAuthority claims', async () => {
    const now = new Date();
    const expiresAt = Math.floor(now.getTime() / 1000) + 3600;
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const cloudAgentAuthority = {
      version: 1 as const,
      ownerId: 'user-xyz-789',
      parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
      organizationId,
      authorizationId: '12345678-1234-4234-8234-123456789abc',
      expiresAt,
    };
    const { token } = await signModernKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: 'cloud-agent-next',
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      now,
      extra: { organizationId, cloudAgentAuthority },
    });

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: TEST_JWT_SECRET,
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper,
        resourceAudience: { audience: 'cloud-agent-next', mode: 'allow-legacy' },
      })
    ).resolves.toEqual({
      userId: 'user-xyz-789',
      organizationId,
      cloudAgentAuthority,
    });
  });

  it('rejects mutually configured audience policies explicitly', async () => {
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token: null,
        nextAuthSecret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
        audience: 'legacy-audience',
        resourceAudience: { audience: 'resource-audience', mode: 'required' },
      } as never)
    ).rejects.toThrow('mutually exclusive');
  });
});

describe('internal service tokens (no apiTokenPepper, no env)', () => {
  beforeEach(() => {
    clearSecretCacheForTest();
    userResultByUserId.clear();
    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  async function signInternalToken(
    options: { lifetimeSeconds?: number; issuedAt?: boolean; issuedAtOffsetSeconds?: number } = {}
  ): Promise<string> {
    const issuedAt = Math.floor(Date.now() / 1000) + (options.issuedAtOffsetSeconds ?? 0);
    const signer = new SignJWT({
      version: 3,
      kiloUserId: 'user-xyz-789',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime(issuedAt + (options.lifetimeSeconds ?? 3600));
    return (options.issuedAt === false ? signer : signer.setIssuedAt(issuedAt)).sign(
      new TextEncoder().encode(TEST_JWT_SECRET)
    );
  }

  async function signModernInternalToken(issuedAtOffsetSeconds = 0): Promise<string> {
    const { token } = await signModernKiloToken({
      userId: 'user-xyz-789',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      audience: 'session-ingest',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      now: new Date(Date.now() + issuedAtOffsetSeconds * 1000),
    });
    return token;
  }

  function verifyInternalToken(token: string, workerEnv?: string) {
    return verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
      token,
      nextAuthSecret: { get: async () => TEST_JWT_SECRET },
      ...(workerEnv ? { workerEnv } : {}),
      connectionString: 'postgres://test',
      getUserPepper,
    });
  }

  function verifyModernInternalToken(token: string) {
    return verifyKiloBearerOrInternalAssertionAgainstCurrentPepper({
      token,
      nextAuthSecret: TEST_JWT_SECRET,
      connectionString: 'postgres://test',
      getUserPepper,
      resourceAudience: { audience: 'session-ingest', mode: 'allow-legacy' },
    });
  }

  it('succeeds when workerEnv is omitted and the user is active', async () => {
    const token = await signInternalToken();

    await expect(verifyInternalToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('accepts a modern audience-bound internal-service assertion without a pepper claim', async () => {
    const token = await signModernInternalToken();

    await expect(verifyModernInternalToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('refuses legacy and modern claimless assertions at the user-credential verifier', async () => {
    const legacy = await signInternalToken({ lifetimeSeconds: 300 });
    const modern = await signModernInternalToken();

    await expect(verifyToken(legacy)).resolves.toBeNull();
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token: modern,
        nextAuthSecret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
        getUserPepper,
        resourceAudience: { audience: 'session-ingest', mode: 'allow-legacy' },
      })
    ).resolves.toBeNull();
    userResultByUserId.set('user-xyz-789', { pepper: null, blocked: false });
    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token: legacy,
        nextAuthSecret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
        getUserPepper,
      })
    ).resolves.toBeNull();
  });

  it('rejects a claimless token that lives longer than one hour for an account with a pepper', async () => {
    const token = await signInternalToken({ lifetimeSeconds: 157_680_000 });

    await expect(verifyInternalToken(token)).resolves.toBeNull();
  });

  it('rejects a claimless long-lived token for an account without a pepper', async () => {
    userResultByUserId.set('user-xyz-789', { pepper: null, blocked: false });
    const token = await signInternalToken({ lifetimeSeconds: 3601 });

    await expect(verifyInternalToken(token)).resolves.toBeNull();
  });

  it('rejects a claimless token without an issue time', async () => {
    const token = await signInternalToken({ issuedAt: false, lifetimeSeconds: 300 });

    await expect(verifyInternalToken(token)).resolves.toBeNull();
  });

  it('rejects legacy and modern claimless assertions issued more than a minute ahead', async () => {
    const legacy = await signInternalToken({ lifetimeSeconds: 300, issuedAtOffsetSeconds: 120 });
    const modern = await signModernInternalToken(3000);

    await expect(verifyInternalToken(legacy)).resolves.toBeNull();
    await expect(verifyModernInternalToken(modern)).resolves.toBeNull();
  });

  it('accepts a claimless assertion issued within the clock-skew allowance', async () => {
    const token = await signInternalToken({ lifetimeSeconds: 300, issuedAtOffsetSeconds: 30 });

    await expect(verifyInternalToken(token)).resolves.toEqual({ userId: 'user-xyz-789' });
  });

  it('fails when workerEnv is provided', async () => {
    const token = await signInternalToken();

    await expect(verifyInternalToken(token, 'production')).resolves.toBeNull();
  });

  it('fails when blocked_reason is set', async () => {
    userResultByUserId.set('user-xyz-789', { pepper: null, blocked: true });
    const token = await signInternalToken();

    await expect(verifyInternalToken(token)).resolves.toBeNull();
  });
});

describe('C15 deviceSessionId compatibility', () => {
  const deviceSessionId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    clearSecretCacheForTest();
    userResultByUserId.clear();
    userResultByUserId.set('user-xyz-789', { pepper: 'pepper-current', blocked: false });
  });

  async function signDeviceToken(id: string) {
    return signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      extra: { deviceSessionId: id },
    });
  }

  function verifyDeviceToken(
    token: string,
    getActiveDeviceSession: (connection: string, id: string, userId: string) => Promise<boolean>
  ) {
    return verifyKiloBearerAgainstCurrentPepper({
      token,
      nextAuthSecret: { get: async () => TEST_JWT_SECRET },
      workerEnv: 'production',
      connectionString: 'postgres://test',
      getUserPepper,
      getActiveDeviceSession,
    });
  }

  it('accepts a token whose device session is active and returns the session id', async () => {
    const { token } = await signDeviceToken(deviceSessionId);
    const lookup = vi.fn(async () => true);

    await expect(verifyDeviceToken(token, lookup)).resolves.toEqual({
      userId: 'user-xyz-789',
      deviceSessionId,
    });
    expect(lookup).toHaveBeenCalledWith('postgres://test', deviceSessionId, 'user-xyz-789');
  });

  it('uses one combined connection and query by default for device-session tokens', async () => {
    vi.mocked(getWorkerDb).mockReset();
    const select = vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            {
              api_token_pepper: 'pepper-current',
              blocked_at: null,
              blocked_reason: null,
              device_session_active: true,
              checked_at: new Date(),
            },
          ],
        }),
      }),
    }));
    vi.mocked(getWorkerDb).mockReturnValue({
      select,
    } as unknown as ReturnType<typeof getWorkerDb>);
    const { token } = await signDeviceToken(deviceSessionId);

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        workerEnv: 'production',
        connectionString: 'postgres://test',
      })
    ).resolves.toEqual({ userId: 'user-xyz-789', deviceSessionId });
    expect(getWorkerDb).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('keeps the custom device-session lookup dispatch when an override is supplied', async () => {
    const { token } = await signDeviceToken(deviceSessionId);
    const lookup = vi.fn(async () => true);

    await expect(
      verifyKiloBearerAgainstCurrentPepper({
        token,
        nextAuthSecret: { get: async () => TEST_JWT_SECRET },
        workerEnv: 'production',
        connectionString: 'postgres://test',
        getUserPepper,
        getActiveDeviceSession: lookup,
      })
    ).resolves.toEqual({ userId: 'user-xyz-789', deviceSessionId });
    expect(lookup).toHaveBeenCalledWith('postgres://test', deviceSessionId, 'user-xyz-789');
  });

  it('rejects missing, revoked and foreign-owner sessions', async () => {
    const { token } = await signDeviceToken(deviceSessionId);

    await expect(verifyDeviceToken(token, async () => false)).resolves.toBeNull();
  });

  it('rejects a malformed device session id without querying', async () => {
    const { token } = await signDeviceToken('not-a-uuid');
    const lookup = vi.fn(async () => true);

    await expect(verifyDeviceToken(token, lookup)).resolves.toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('propagates a device-session lookup failure instead of reporting an invalid token', async () => {
    const { token } = await signDeviceToken(deviceSessionId);

    await expect(
      verifyDeviceToken(token, async () => {
        throw new Error('connection refused');
      })
    ).rejects.toThrow('connection refused');
  });

  it('does not query a device session for a token without the claim', async () => {
    const { token } = await signToken({ pepper: 'pepper-current', tokenSource: 'kilo-chat' });
    const lookup = vi.fn(async () => true);

    await expect(verifyDeviceToken(token, lookup)).resolves.toEqual({ userId: 'user-xyz-789' });
    expect(lookup).not.toHaveBeenCalled();
  });
});
