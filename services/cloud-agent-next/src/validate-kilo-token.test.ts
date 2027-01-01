import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { signKiloToken } from '@kilocode/worker-utils';
import type * as KiloTokenPolicy from '@kilocode/worker-utils/kilo-token-policy';
import jwt from 'jsonwebtoken';
import {
  invalidateOrganizationMembershipCache,
  ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES,
  ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS,
  ORGANIZATION_MEMBERSHIP_NEGATIVE_CACHE_TTL_MS,
  validateKiloToken,
} from './validate-kilo-token.js';

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';

const userRowByUserId = vi.hoisted(
  () =>
    new Map<
      string,
      { pepper: string | null; blockedAt?: string | null; blockedReason?: string | null }
    >()
);
const getWorkerDb = vi.hoisted(() => vi.fn());
const dbFailure = vi.hoisted(() => ({ error: null as Error | null }));
const organizationMembership = vi.hoisted(() => ({
  accessible: false,
  organizationDeletedAt: null as string | null,
  error: null as Error | null,
  lookupCount: 0,
  beforeResolve: null as Promise<void> | (() => Promise<void>) | null,
}));
const resourceVerifications = vi.hoisted(() => ({ count: 0 }));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb,
}));

vi.mock('@kilocode/worker-utils/kilo-token-policy', async importOriginal => {
  const actual = await importOriginal<typeof KiloTokenPolicy>();
  return {
    ...actual,
    verifyKiloTokenForResource: (...args: Parameters<typeof actual.verifyKiloTokenForResource>) => {
      resourceVerifications.count += 1;
      return actual.verifyKiloTokenForResource(...args);
    },
  };
});

getWorkerDb.mockImplementation(() => ({
  select: (fields: Record<string, unknown> = {}) => ({
    from: () => {
      const membershipChain = {
        leftJoin: () => membershipChain,
        where: (condition: SQL) => ({
          limit: async () => {
            organizationMembership.lookupCount += 1;
            const accessible = organizationMembership.accessible;
            const organizationDeletedAt = organizationMembership.organizationDeletedAt;
            const beforeResolve = organizationMembership.beforeResolve;
            if (beforeResolve) {
              await (typeof beforeResolve === 'function' ? beforeResolve() : beforeResolve);
            }
            if (organizationMembership.error) throw organizationMembership.error;
            if (!accessible) return [];
            if (organizationDeletedAt !== null) {
              const query = new PgDialect().sqlToQuery(condition).sql;
              // Without the deleted_at filter the live membership row survives.
              return query.includes('"organizations"."deleted_at" is null')
                ? []
                : [{ directRole: 'member', inheritedRole: null }];
            }
            return [{ directRole: 'member', inheritedRole: null }];
          },
        }),
      };
      return {
        ...membershipChain,
        where: (condition?: SQL) => ({
          limit: async () => {
            if (dbFailure.error) throw dbFailure.error;
            const params = condition ? new PgDialect().sqlToQuery(condition).params : [];
            const userId = typeof params[0] === 'string' ? params[0] : 'user-1';
            const row = userRowByUserId.get(userId);
            if (!row) return [];
            return [
              {
                api_token_pepper: row.pepper,
                blocked_at: row.blockedAt ?? null,
                blocked_reason: row.blockedReason ?? null,
                ...('device_session_active' in fields
                  ? { device_session_active: true, checked_at: new Date() }
                  : {}),
              },
            ];
          },
        }),
      };
    },
  }),
}));

function signResourceToken(
  claims: Record<string, unknown>,
  options: jwt.SignOptions = { algorithm: 'HS256', expiresIn: '1 hour' }
): string {
  return jwt.sign({ version: 3, kiloUserId: 'user-1', ...claims }, TEST_JWT_SECRET, options);
}

const validParams = { secret: TEST_JWT_SECRET, connectionString: 'postgres://test' };
const otherConnectionString = validParams.connectionString.replace('test', 'other');

function bearerAuth(token: string): string {
  return ['Bearer', token].join(' ');
}

function scopedControlToken(overrides: Record<string, unknown> = {}) {
  const expiresAt = Math.floor(Date.now() / 1000) + 24 * 3600;
  const cloudAgentAuthority = {
    version: 1,
    ownerId: 'user-1',
    parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    expiresAt,
  };
  return {
    cloudAgentAuthority,
    token: signResourceToken(
      {
        apiTokenPepper: 'pepper-current',
        aud: 'cloud-agent-next',
        exp: expiresAt,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        cloudAgentAuthority,
        ...overrides,
      },
      { algorithm: 'HS256' }
    ),
  };
}

describe('validateKiloToken', () => {
  beforeEach(() => {
    userRowByUserId.clear();
    getWorkerDb.mockClear();
    dbFailure.error = null;
    organizationMembership.accessible = false;
    organizationMembership.organizationDeletedAt = null;
    organizationMembership.error = null;
    organizationMembership.lookupCount = 0;
    organizationMembership.beforeResolve = null;
    resourceVerifications.count = 0;
    invalidateOrganizationMembershipCache();
  });

  it('returns a configuration error when NEXTAUTH_SECRET is missing', async () => {
    await expect(
      validateKiloToken('Bearer token', { secret: null, connectionString: 'postgres://test' })
    ).resolves.toEqual({
      success: false,
      error: 'NEXTAUTH_SECRET is not configured on the worker',
    });
  });

  it('refuses disallowed cloudAgentAuthority before any database lookup on a single verification', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const { token } = scopedControlToken();

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Cloud Agent authority only permits internal preparation',
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(resourceVerifications.count).toBe(1);
  });

  it('retains verified authority only for explicitly allowed internal preparation', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const { token, cloudAgentAuthority } = scopedControlToken();
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Cloud Agent authority only permits internal preparation',
    });
    await expect(
      validateKiloToken(bearerAuth(token), { ...validParams, allowCloudAgentAuthority: true })
    ).resolves.toMatchObject({
      success: true,
      userId: 'user-1',
      token,
      cloudAgentAuthority,
    });
    expect(resourceVerifications.count).toBe(2);
  });

  it.each([
    { aud: 'kilo-api' },
    { aud: ['kilo-api', 'cloud-agent-next'] },
    { credentialExchange: true },
    { tokenPurpose: 'human-api' },
    { runtimeAdmission: {} },
    { deviceId: 'unexpected' },
    { exp: Math.floor(Date.now() / 1000) + 3600 },
  ])(
    'rejects invalid scoped control claims %j without accepting ordinary-user fallback',
    async overrides => {
      userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
      const { token } = scopedControlToken(overrides);
      await expect(
        validateKiloToken(bearerAuth(token), { ...validParams, allowCloudAgentAuthority: true })
      ).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
    }
  );

  it('rejects a malformed cloudAgentAuthority claim as an invalid token before a membership lookup', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const { token } = scopedControlToken({
      cloudAgentAuthority: {
        ...scopedControlToken().cloudAgentAuthority,
        authorizationId: 'not-a-uuid',
      },
    });

    await expect(
      validateKiloToken(bearerAuth(token), { ...validParams, allowCloudAgentAuthority: true })
    ).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('returns an error when the Authorization header is missing or malformed', async () => {
    await expect(
      validateKiloToken(null, { secret: TEST_JWT_SECRET, connectionString: 'postgres://test' })
    ).resolves.toEqual({
      success: false,
      error: 'Missing or malformed Authorization header',
    });
  });

  it('accepts a token for an active account with the current pepper', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });

    await expect(
      validateKiloToken(bearerAuth(token), {
        secret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
      })
    ).resolves.toMatchObject({ success: true, userId: 'user-1', token });
    expect(resourceVerifications.count).toBe(1);
  });

  it('accepts legacy app-builder and cloud-agent tokens and forwards their original token', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });

    for (const tokenSource of ['app-builder', 'cloud-agent']) {
      const token = signResourceToken({ apiTokenPepper: 'pepper-current', tokenSource });
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: true,
        userId: 'user-1',
        token,
        tokenSource,
      });
    }
  });

  it('forwards credential purpose and service markers for classification', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({
      apiTokenPepper: 'pepper-current',
      aud: 'cloud-agent-next',
      organizationId,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      internalApiUse: true,
      tokenSource: 'webhook',
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: 'user-1',
        authorizationPepper: 'pepper-current',
      },
    });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      userId: 'user-1',
      organizationId,
      tokenPurpose: 'internal-service',
      internalApiUse: true,
      tokenSource: 'webhook',
      runtimeAdmissionSource: 'automation',
    });
  });

  it('accepts matching cloud-agent-next audiences as a string or an array', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });

    for (const aud of ['cloud-agent-next', ['another-service', 'cloud-agent-next']]) {
      const token = signResourceToken({ apiTokenPepper: 'pepper-current', aud });
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
        success: true,
        userId: 'user-1',
      });
    }
  });

  it('rejects non-target or malformed audiences before constructing a database client', async () => {
    const tokens = [
      signResourceToken({ aud: 'kilo-api' }),
      signResourceToken({ aud: 'kilo-gateway' }),
      signResourceToken({ aud: 'foreign-service' }),
      signResourceToken({ aud: [] }),
      signResourceToken({ aud: [null] }),
      signResourceToken({ aud: { audience: 'cloud-agent-next' } }),
    ];

    for (const token of tokens) {
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
    }
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('preserves bot IDs and refuses absent, null, and stale pepper claims', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const currentPepper = signResourceToken({
      botId: 'bot-1',
      apiTokenPepper: 'pepper-current',
      aud: 'cloud-agent-next',
    });
    const absentPepper = signResourceToken({ botId: 'bot-1', aud: 'cloud-agent-next' });
    const nullPepper = signResourceToken({ apiTokenPepper: null, aud: 'cloud-agent-next' });
    const stalePepper = signResourceToken({
      apiTokenPepper: 'pepper-stale',
      aud: 'cloud-agent-next',
    });

    await expect(validateKiloToken(bearerAuth(currentPepper), validParams)).resolves.toEqual({
      success: true,
      userId: 'user-1',
      token: currentPepper,
      botId: 'bot-1',
    });
    await expect(validateKiloToken(bearerAuth(absentPepper), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    await expect(validateKiloToken(bearerAuth(nullPepper), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    await expect(validateKiloToken(bearerAuth(stalePepper), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
  });

  it.each([null, 'pepper-current'])(
    'refuses a legacy Session Ingest assertion for an account with pepper %s',
    async pepper => {
      userRowByUserId.set('user-1', { pepper, blockedReason: null });
      const sessionIngestAssertion = signResourceToken({});

      await expect(
        validateKiloToken(bearerAuth(sessionIngestAssertion), validParams)
      ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
    }
  );

  it('accepts a null pepper only for an account with a null pepper', async () => {
    userRowByUserId.set('user-1', { pepper: null, blockedReason: null });
    const token = signResourceToken({ apiTokenPepper: null });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      userId: 'user-1',
    });
  });

  it('skips the environment check when omitted and enforces it when supplied', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', env: 'production' });
    const tokenWithoutEnv = signResourceToken({ apiTokenPepper: 'pepper-current' });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      userId: 'user-1',
    });
    await expect(
      validateKiloToken(bearerAuth(token), { ...validParams, workerEnv: 'production' })
    ).resolves.toMatchObject({ success: true, userId: 'user-1' });
    await expect(
      validateKiloToken(bearerAuth(token), { ...validParams, workerEnv: 'staging' })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
    await expect(
      validateKiloToken(bearerAuth(tokenWithoutEnv), { ...validParams, workerEnv: 'production' })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('accepts legacy tokens without dates through the resource verifier', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const token = signResourceToken(
      { apiTokenPepper: 'pepper-current', tokenSource: 'cloud-agent' },
      { algorithm: 'HS256', noTimestamp: true }
    );

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      userId: 'user-1',
    });
  });

  it('rejects a token with a stale pepper', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: 'pepper-stale',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });

    await expect(
      validateKiloToken(bearerAuth(token), {
        secret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
      })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('refuses an account whose block timestamp is set', async () => {
    userRowByUserId.set('user-1', {
      pepper: 'pepper-current',
      blockedAt: '2026-10-01T00:00:00.000Z',
    });
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });

    await expect(
      validateKiloToken(bearerAuth(token), {
        secret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
      })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('rejects a token for a blocked account', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: 'manual block' });
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: 'pepper-current',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
    });

    await expect(
      validateKiloToken(bearerAuth(token), {
        secret: TEST_JWT_SECRET,
        connectionString: 'postgres://test',
      })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
  });

  it('rejects a missing user and propagates database failures after token verification', async () => {
    const token = signResourceToken({ apiTokenPepper: 'pepper-current' });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });

    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    dbFailure.error = new Error('database unavailable');
    await expect(validateKiloToken(bearerAuth(token), validParams)).rejects.toThrow(
      'database unavailable'
    );
  });

  it('verifies live organization membership for a legacy organization-bound token', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId,
    });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: true,
      userId: 'user-1',
      token,
      organizationId,
    });
    expect(resourceVerifications.count).toBe(1);
  });

  it('canonicalizes an uppercase organization id claim to lowercase', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId: organizationId.toUpperCase(),
    });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: true,
      userId: 'user-1',
      token,
      organizationId,
    });
    expect(resourceVerifications.count).toBe(1);
  });

  it.each([
    ['a removed member', false, null],
    ['a soft-deleted organization', true, '2026-01-01T00:00:00.000Z'],
  ] as const)(
    'refuses a legacy organization-bound token for %s',
    async (_description, accessible, organizationDeletedAt) => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
      organizationMembership.accessible = accessible;
      organizationMembership.organizationDeletedAt = organizationDeletedAt;
      const token = signResourceToken({
        apiTokenPepper: 'pepper-current',
        organizationId,
      });

      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
    }
  );

  it.each([
    'not-a-uuid',
    '11111111-1111-4111-8111-11111111111Z',
    '11111111111141118111111111111111',
  ])(
    'rejects a legacy organization-bound token with malformed organizationId %s',
    async organizationId => {
      userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
      organizationMembership.accessible = true;
      const token = signResourceToken({
        apiTokenPepper: 'pepper-current',
        organizationId,
      });

      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
      expect(getWorkerDb).not.toHaveBeenCalled();
    }
  );

  it('skips the organization membership lookup for a legacy token without an organizationId', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    const token = signResourceToken({ apiTokenPepper: 'pepper-current' });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: true,
      userId: 'user-1',
      token,
    });
    expect(getWorkerDb).toHaveBeenCalledTimes(1);
    expect(resourceVerifications.count).toBe(1);
  });

  it('surfaces verified ssoOrganizationId only on non-exchangeable cloud-agent-next human-api control tokens', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;

    const validToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      aud: 'cloud-agent-next',
      tokenPurpose: 'human-api',
      credentialExchange: false,
      tokenSource: 'cloud-agent',
      organizationId,
      ssoOrganizationId: 'org_workos_synthetic_1',
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: 'user-1',
        authorizationPepper: 'pepper-current',
      },
    });
    await expect(validateKiloToken(bearerAuth(validToken), validParams)).resolves.toEqual({
      success: true,
      userId: 'user-1',
      token: validToken,
      organizationId,
      tokenPurpose: 'human-api',
      tokenSource: 'cloud-agent',
      runtimeAdmissionSource: 'user',
      ssoOrganizationId: 'org_workos_synthetic_1',
    });

    const audienceLessToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      tokenPurpose: 'human-api',
      credentialExchange: false,
      ssoOrganizationId: 'org_workos_synthetic_1',
    });
    const audienceLessResult = await validateKiloToken(bearerAuth(audienceLessToken), validParams);
    expect(audienceLessResult).toMatchObject({ success: true });
    expect(audienceLessResult).not.toHaveProperty('ssoOrganizationId');

    const deviceAccessToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      aud: 'cloud-agent-next',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      ssoOrganizationId: 'org_workos_synthetic_1',
    });
    const deviceAccessResult = await validateKiloToken(bearerAuth(deviceAccessToken), validParams);
    expect(deviceAccessResult).toMatchObject({ success: true });
    expect(deviceAccessResult).not.toHaveProperty('ssoOrganizationId');

    const exchangeableToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      aud: 'cloud-agent-next',
      tokenPurpose: 'human-api',
      credentialExchange: true,
      ssoOrganizationId: 'org_workos_synthetic_1',
    });
    const exchangeableResult = await validateKiloToken(bearerAuth(exchangeableToken), validParams);
    expect(exchangeableResult).toMatchObject({ success: true });
    expect(exchangeableResult).not.toHaveProperty('ssoOrganizationId');
  });

  it('returns a retryable result and omits SQL parameters from logs on organization lookup failure', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.error = new Error(`Failed query: ${organizationId} user-1`);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const token = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId,
    });
    try {
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        unavailable: true,
        error: 'Authentication is temporarily unavailable',
      });
      expect(log.mock.calls).toEqual([
        [
          JSON.stringify({
            event: 'organization_membership_check_failed',
            receiver: 'cloud-agent-next',
            stage: 'legacy_auth',
          }),
        ],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['a malformed token', 'not-a-jwt'],
    ['a token with an invalid schema', signResourceToken({ version: 2 })],
    [
      'a token signed with another secret',
      jwt.sign({ version: 3, kiloUserId: 'user-1' }, 'other-secret'),
    ],
    [
      'an expired token',
      jwt.sign({ version: 3, kiloUserId: 'user-1' }, TEST_JWT_SECRET, { expiresIn: -1 }),
    ],
  ])('rejects %s', async (_description, token) => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('reuses a resolved membership decision while keeping account checks live', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      organizationId,
    });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
      organizationId,
    });
    expect(organizationMembership.lookupCount).toBe(1);

    userRowByUserId.set('user-1', { pepper: 'pepper-rotated', blockedReason: null });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    expect(organizationMembership.lookupCount).toBe(1);
  });

  it('shares one cache entry across uppercase and lowercase organization claims', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const lowercaseToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId,
    });
    const uppercaseToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId: organizationId.toUpperCase(),
    });

    await expect(validateKiloToken(bearerAuth(lowercaseToken), validParams)).resolves.toMatchObject(
      { success: true, organizationId }
    );
    await expect(validateKiloToken(bearerAuth(uppercaseToken), validParams)).resolves.toMatchObject(
      { success: true, organizationId }
    );
    expect(organizationMembership.lookupCount).toBe(1);
  });

  it('expires positive membership entries after the positive TTL', async () => {
    expect(ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS).toBeLessThan(30_000);
    expect(ORGANIZATION_MEMBERSHIP_NEGATIVE_CACHE_TTL_MS).toBeLessThan(
      ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS
    );
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });
      const first = await validateKiloToken(bearerAuth(token), validParams);
      expect(first).toMatchObject({ success: true, organizationId });
      expect(organizationMembership.lookupCount).toBe(1);

      vi.setSystemTime(Date.now() + ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS - 1);
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
        success: true,
      });
      expect(organizationMembership.lookupCount).toBe(1);

      vi.setSystemTime(Date.now() + 1);
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
        success: true,
      });
      expect(organizationMembership.lookupCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires negative membership entries after the negative TTL', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
      expect(organizationMembership.lookupCount).toBe(1);

      vi.setSystemTime(Date.now() + ORGANIZATION_MEMBERSHIP_NEGATIVE_CACHE_TTL_MS - 1);
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
      expect(organizationMembership.lookupCount).toBe(1);

      vi.setSystemTime(Date.now() + 1);
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        error: 'Invalid or expired token',
      });
      expect(organizationMembership.lookupCount).toBe(2);

      organizationMembership.accessible = true;
      vi.setSystemTime(Date.now() + ORGANIZATION_MEMBERSHIP_NEGATIVE_CACHE_TTL_MS + 1);
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
        success: true,
        organizationId,
      });
      expect(organizationMembership.lookupCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache transient membership lookup failures and recovers on the next request', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.error = new Error('database unavailable');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
        success: false,
        unavailable: true,
        error: 'Authentication is temporarily unavailable',
      });
      expect(organizationMembership.lookupCount).toBe(1);
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'organization_membership_check_failed',
          receiver: 'cloud-agent-next',
          stage: 'legacy_auth',
        })
      );

      organizationMembership.error = null;
      organizationMembership.accessible = true;
      await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
        success: true,
        organizationId,
      });
      expect(organizationMembership.lookupCount).toBe(2);
    } finally {
      log.mockRestore();
    }
  });

  it('supports targeted and global membership cache invalidation', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(1);

    invalidateOrganizationMembershipCache({
      connectionString: otherConnectionString,
      userId: 'user-1',
      organizationId,
    });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(1);

    invalidateOrganizationMembershipCache({
      connectionString: validParams.connectionString,
      userId: 'user-1',
      organizationId: organizationId.toUpperCase(),
    });
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(2);

    invalidateOrganizationMembershipCache();
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(3);
  });

  it('does not let an in-flight lookup repopulate the cache after invalidation', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    let release!: () => void;
    organizationMembership.beforeResolve = new Promise<void>(resolve => {
      release = resolve;
    });
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    const first = validateKiloToken(bearerAuth(token), validParams);
    await vi.waitFor(() => {
      expect(organizationMembership.lookupCount).toBe(1);
    });
    invalidateOrganizationMembershipCache();
    organizationMembership.beforeResolve = null;
    release();
    await expect(first).resolves.toMatchObject({ success: true, organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(2);
  });

  it('does not let an in-flight lookup repopulate an entry removed by targeted invalidation', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    let release!: () => void;
    organizationMembership.beforeResolve = new Promise<void>(resolve => {
      release = resolve;
    });
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    const first = validateKiloToken(bearerAuth(token), validParams);
    await vi.waitFor(() => {
      expect(organizationMembership.lookupCount).toBe(1);
    });
    invalidateOrganizationMembershipCache({
      connectionString: validParams.connectionString,
      userId: 'user-1',
      organizationId,
    });
    organizationMembership.beforeResolve = null;
    release();
    await expect(first).resolves.toMatchObject({ success: true, organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(2);
  });

  it('does not let an older concurrent lookup overwrite a newer membership decision', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const releases: Array<() => void> = [];
    organizationMembership.beforeResolve = () =>
      new Promise<void>(resolve => {
        releases.push(resolve);
      });
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    const older = validateKiloToken(bearerAuth(token), validParams);
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    organizationMembership.accessible = false;
    const newer = validateKiloToken(bearerAuth(token), validParams);
    await vi.waitFor(() => {
      expect(releases).toHaveLength(2);
    });

    releases[1]();
    await expect(newer).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
    releases[0]();
    await expect(older).resolves.toMatchObject({ success: true, organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toEqual({
      success: false,
      error: 'Invalid or expired token',
    });
    expect(organizationMembership.lookupCount).toBe(2);
  });

  it('bypasses cached positive membership on fresh revalidation', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    const token = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });

    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    organizationMembership.accessible = false;
    await expect(validateKiloToken(bearerAuth(token), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(1);

    await expect(
      validateKiloToken(bearerAuth(token), {
        ...validParams,
        skipOrganizationMembershipCache: true,
      })
    ).resolves.toEqual({ success: false, error: 'Invalid or expired token' });
    expect(organizationMembership.lookupCount).toBe(2);
  });

  it('keeps the membership cache bounded with LRU eviction', async () => {
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const tokenFor = (index: number) =>
        signResourceToken({
          apiTokenPepper: 'pepper-current',
          organizationId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
        });

      for (let index = 0; index < ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES; index += 1) {
        await expect(
          validateKiloToken(bearerAuth(tokenFor(index)), validParams)
        ).resolves.toMatchObject({ success: true });
      }
      expect(organizationMembership.lookupCount).toBe(ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES);

      await expect(validateKiloToken(bearerAuth(tokenFor(0)), validParams)).resolves.toMatchObject({
        success: true,
      });
      expect(organizationMembership.lookupCount).toBe(ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES);

      const overflowIndex = ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES;
      await expect(
        validateKiloToken(bearerAuth(tokenFor(overflowIndex)), validParams)
      ).resolves.toMatchObject({ success: true });
      expect(organizationMembership.lookupCount).toBe(
        ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES + 1
      );

      await expect(validateKiloToken(bearerAuth(tokenFor(0)), validParams)).resolves.toMatchObject({
        success: true,
      });
      expect(organizationMembership.lookupCount).toBe(
        ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES + 1
      );

      await expect(validateKiloToken(bearerAuth(tokenFor(1)), validParams)).resolves.toMatchObject({
        success: true,
      });
      expect(organizationMembership.lookupCount).toBe(
        ORGANIZATION_MEMBERSHIP_CACHE_MAX_ENTRIES + 2
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates membership cache entries by connection, user, and organization', async () => {
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
    userRowByUserId.set('user-1', { pepper: 'pepper-current', blockedReason: null });
    organizationMembership.accessible = true;

    const firstToken = signResourceToken({ apiTokenPepper: 'pepper-current', organizationId });
    await expect(validateKiloToken(bearerAuth(firstToken), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(1);

    await expect(
      validateKiloToken(bearerAuth(firstToken), {
        ...validParams,
        connectionString: otherConnectionString,
      })
    ).resolves.toMatchObject({ success: true });
    expect(organizationMembership.lookupCount).toBe(2);

    userRowByUserId.set('user-2', { pepper: 'pepper-current', blockedReason: null });
    const otherUserToken = signResourceToken({
      kiloUserId: 'user-2',
      apiTokenPepper: 'pepper-current',
      organizationId,
    });
    await expect(validateKiloToken(bearerAuth(otherUserToken), validParams)).resolves.toMatchObject(
      { success: true, userId: 'user-2' }
    );
    expect(organizationMembership.lookupCount).toBe(3);

    const otherOrgToken = signResourceToken({
      apiTokenPepper: 'pepper-current',
      organizationId: otherOrganizationId,
    });
    await expect(validateKiloToken(bearerAuth(otherOrgToken), validParams)).resolves.toMatchObject({
      success: true,
    });
    expect(organizationMembership.lookupCount).toBe(4);
  });
});

it('returns a retryable result and omits SQL parameters from logs on device lookup failure', async () => {
  const deviceSessionId = crypto.randomUUID();
  const userId = 'user-1';
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  getWorkerDb.mockImplementationOnce(() => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            throw new Error(`Failed query: ${deviceSessionId} ${userId}`);
          },
        }),
      }),
    }),
  }));
  try {
    const { token } = await signKiloToken({
      userId,
      pepper: 'pepper-1',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 600,
      extra: { deviceSessionId },
    });
    await expect(
      validateKiloToken(bearerAuth(token), {
        secret: TEST_JWT_SECRET,
        connectionString: 'postgres://local',
      })
    ).resolves.toEqual({
      success: false,
      unavailable: true,
      error: 'Authentication is temporarily unavailable',
    });
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          event: 'device_session_check_failed',
          receiver: 'cloud-agent-next',
          stage: 'legacy_auth',
        }),
      ],
    ]);
  } finally {
    log.mockRestore();
  }
});
