import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db';
import { decodeJwt } from 'jose';
import { signModernKiloToken, verifyKiloTokenForPolicy } from './kilo-token-policy.js';
import {
  assertRuntimeAdmissionActive,
  checkRuntimeAuthorization,
  createRuntimeAuthorization,
  createRuntimeAuthorizationForAdmission,
  renewRuntimeAuthorization,
  renewRuntimeToken,
  sealRuntimeAuthorization,
  unsealRuntimeAuthorization,
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
  RuntimeAuthorizationSchema,
} from './runtime-authorization.js';
import type {
  RuntimeAuthorizationAdapters,
  RuntimeAuthorizationPrincipal,
} from './runtime-authorization.js';

vi.mock('@kilocode/db', async () => {
  const schema = await import('@kilocode/db/schema');
  return {
    getWorkerDb: vi.fn(),
    kilocode_users: schema.kilocode_users,
    organization_memberships: schema.organization_memberships,
    organizations: schema.organizations,
  };
});

const secret = 'runtime-authorization-test-secret-at-least-32';
const principals = new Map<string, RuntimeAuthorizationPrincipal>([
  [
    'user',
    {
      id: 'user',
      apiTokenPepper: 'user-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: false,
    },
  ],
  [
    'bot',
    { id: 'bot', apiTokenPepper: 'bot-pepper', blockedAt: null, blockedReason: null, isBot: true },
  ],
]);
const memberships = new Map([
  ['org:user', { id: 'membership-user', role: 'admin', organizationDeletedAt: null }],
  ['org:bot', { id: 'membership-bot', role: 'member', organizationDeletedAt: null }],
]);
/** Live device sessions, keyed by `<device session>:<user>`. */
const liveDeviceSessions = new Set<string>();

function adapters(): RuntimeAuthorizationAdapters {
  return {
    getPrincipal: vi.fn(async ({ userId }) => principals.get(userId) ?? null),
    getMembership: vi.fn(
      async ({ organizationId, userId }) => memberships.get(`${organizationId}:${userId}`) ?? null
    ),
    isDeviceSessionActive: vi.fn(async ({ deviceSessionId, userId }) =>
      liveDeviceSessions.has(`${deviceSessionId}:${userId}`)
    ),
  };
}

async function admission(
  options: {
    userId?: string;
    authorizationUserId?: string;
    source?: 'user' | 'automation';
    audience?: string | string[];
    expiresInSeconds?: number;
    env?: string | undefined;
    deviceSessionId?: string;
    factoryGrantId?: string;
  } = {}
) {
  const source = options.source ?? 'user';
  const userId = options.userId ?? 'user';
  const authorizationUserId = options.authorizationUserId ?? 'user';
  return signModernKiloToken({
    userId,
    pepper: principals.get(userId)?.apiTokenPepper ?? null,
    secret,
    expiresInSeconds: options.expiresInSeconds ?? 300,
    audience: options.audience ?? 'cloud-agent-next',
    tokenPurpose:
      source === 'user'
        ? options.deviceSessionId === undefined
          ? 'human-api'
          : 'device-access'
        : 'internal-service',
    credentialExchange: false,
    ...(options.env === undefined && !('env' in options)
      ? { env: 'production' }
      : { env: options.env }),
    extra: {
      organizationId: 'org',
      ...(options.deviceSessionId === undefined
        ? {}
        : { deviceSessionId: options.deviceSessionId }),
      runtimeAdmission: {
        source,
        factoryGrantId: options.factoryGrantId,
        authorizationUserId,
        authorizationPepper: principals.get(authorizationUserId)?.apiTokenPepper ?? null,
      },
    },
  });
}

const commonInput = {
  secret,
  connectionString: 'postgres://unused',
  resourceKind: 'cloud-agent-next' as const,
  resourceId: 'session',
  organizationId: 'org',
  environment: 'production' as const,
  adapters: adapters(),
};

describe('runtime authorization', () => {
  beforeEach(() => {
    principals.set('user', {
      id: 'user',
      apiTokenPepper: 'user-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: false,
    });
    principals.set('bot', {
      id: 'bot',
      apiTokenPepper: 'bot-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: true,
    });
    memberships.set('org:user', {
      id: 'membership-user',
      role: 'admin',
      organizationDeletedAt: null,
    });
    memberships.set('org:bot', {
      id: 'membership-bot',
      role: 'member',
      organizationDeletedAt: null,
    });
    liveDeviceSessions.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getWorkerDb).mockReset();
  });
  it('binds Factory runtime authority to the consenting user, never a bot or interactive admission', async () => {
    const factoryGrantId = crypto.randomUUID();
    const create = async (source: 'user' | 'automation', userId: string) => {
      const { token } = await admission({
        factoryGrantId,
        source,
        userId,
        authorizationUserId: userId,
      });
      return createRuntimeAuthorization({ ...commonInput, token });
    };
    await expect(create('automation', 'user')).resolves.toMatchObject({
      authorization: {
        bindings: { factoryGrantId, userMembershipId: 'membership-user' },
        source: { admissionSource: 'automation' },
      },
    });
    await expect(create('user', 'user')).rejects.toThrow('Invalid runtime admission');
    await expect(create('automation', 'bot')).rejects.toThrow('Invalid runtime admission');
  });
  it('creates a bound authorization and issues one runtime-only token per destination', async () => {
    const control = await admission();
    const result = await createRuntimeAuthorization({
      ...commonInput,
      token: control.token,
      audienceMode: 'per-destination',
    });

    expect(result.authorization.bindings.userPepperDigest).not.toContain('user-pepper');
    const destinations = ['kilo-api', 'kilo-gateway', 'session-ingest'] as const;
    expect(new Set(destinations.map(destination => result.tokens[destination])).size).toBe(3);
    for (const destination of destinations) {
      const token = result.tokens[destination];
      expect(decodeJwt(token)).toMatchObject({
        aud: destination,
        tokenPurpose: 'delegated-workload',
        credentialExchange: false,
        runtimeAuthorization: { id: result.authorization.id, resourceId: 'session' },
        exp: decodeJwt(result.tokens['kilo-api']).exp,
      });
      await expect(
        verifyKiloTokenForPolicy(token, secret, { audience: destination, mode: 'required' })
      ).resolves.toMatchObject({ userId: 'user' });
      const others = [...destinations, 'cloud-agent-next'].filter(value => value !== destination);
      for (const other of others) {
        await expect(
          verifyKiloTokenForPolicy(token, secret, { audience: other, mode: 'allow-legacy' })
        ).rejects.toThrow();
      }
    }
  });

  it('seals a destination from a verified admission without any bearer', async () => {
    const result = await createRuntimeAuthorizationForAdmission({
      ...commonInput,
      admission: {
        userId: 'user',
        pepper: 'user-pepper',
        organizationId: 'org',
        tokenSource: 'cloud-agent',
      },
    });

    expect(result.authorization).toMatchObject({
      userId: 'user',
      authorizationUserId: 'user',
      organizationId: 'org',
      resourceId: 'session',
      source: { admissionSource: 'user', tokenSource: 'cloud-agent' },
    });
    expect(decodeJwt(result.tokens['kilo-api'])).toMatchObject({
      tokenPurpose: 'delegated-workload',
      runtimeAuthorization: { id: result.authorization.id },
    });
  });

  it('reuses one principal and membership lookup when a user authorizes itself', async () => {
    const lookups = { principal: [] as string[], membership: [] as string[] };
    const counting: RuntimeAuthorizationAdapters = {
      getPrincipal: vi.fn(async ({ userId }) => {
        lookups.principal.push(userId);
        return principals.get(userId) ?? null;
      }),
      getMembership: vi.fn(async ({ organizationId, userId }) => {
        lookups.membership.push(`${organizationId}:${userId}`);
        return memberships.get(`${organizationId}:${userId}`) ?? null;
      }),
      isDeviceSessionActive: vi.fn(async () => true),
    };

    const result = await createRuntimeAuthorizationForAdmission({
      ...commonInput,
      adapters: counting,
      admission: {
        userId: 'user',
        pepper: 'user-pepper',
        organizationId: 'org',
        createdOnPlatform: 'cli',
      },
    });

    expect(result.authorization.source.createdOnPlatform).toBe('cli');
    // One lookup per call, not one per principal: the admitted user is its own authorizer.
    expect(lookups.principal).toEqual(['user']);
    expect(lookups.membership).toEqual(['org:user']);
    await checkRuntimeAuthorization({
      ...commonInput,
      adapters: counting,
      authorization: result.authorization,
    });
    // Renewal deduplicates the same way: one principal and one membership lookup.
    expect(lookups.principal).toEqual(['user', 'user']);
    expect(lookups.membership).toEqual(['org:user', 'org:user']);
  });

  it('refuses a verified admission whose account pepper changed or organization differs', async () => {
    for (const admissionInput of [
      { userId: 'user', pepper: 'rotated-away', organizationId: 'org' },
      { userId: 'user', pepper: null, organizationId: 'org' },
      { userId: 'user', pepper: 'user-pepper', organizationId: 'other-org' },
      { userId: 'user', pepper: 'user-pepper' },
    ]) {
      await expect(
        createRuntimeAuthorizationForAdmission({ ...commonInput, admission: admissionInput })
      ).rejects.toThrow('Invalid runtime admission');
    }
  });

  it('reuses a verified admission snapshot once and refuses forged, expired, or mismatched snapshots', async () => {
    const adapter = adapters();
    const input = {
      ...commonInput,
      adapters: adapter,
      admission: {
        userId: 'user',
        pepper: 'user-pepper',
        organizationId: 'org',
        tokenSource: 'cloud-agent',
      },
    };
    const snapshot = await assertRuntimeAdmissionActive(input);
    expect(adapter.getPrincipal).toHaveBeenCalledTimes(1);

    await expect(
      createRuntimeAuthorizationForAdmission({ ...input, verifiedPrincipal: snapshot })
    ).resolves.toMatchObject({ authorization: { userId: 'user', organizationId: 'org' } });
    expect(adapter.getPrincipal).toHaveBeenCalledTimes(1);

    // The snapshot is single-use.
    await expect(
      createRuntimeAuthorizationForAdmission({ ...input, verifiedPrincipal: snapshot })
    ).rejects.toThrow('Invalid runtime admission');
    expect(adapter.getPrincipal).toHaveBeenCalledTimes(1);

    // A plain principal shape cannot forge the capability.
    for (const forged of [
      {},
      {
        id: 'user',
        apiTokenPepper: 'user-pepper',
        blockedAt: null,
        blockedReason: null,
        isBot: false,
      },
    ]) {
      await expect(
        createRuntimeAuthorizationForAdmission({
          ...input,
          verifiedPrincipal: forged as never,
        })
      ).rejects.toThrow('Invalid runtime admission');
    }

    // A snapshot minted for a different admission is refused.
    await expect(
      createRuntimeAuthorizationForAdmission({
        ...input,
        admission: { ...input.admission, userId: 'other' },
        verifiedPrincipal: await assertRuntimeAdmissionActive(input),
      })
    ).rejects.toThrow('Invalid runtime admission');
    await expect(
      createRuntimeAuthorizationForAdmission({
        ...input,
        admission: { ...input.admission, tokenSource: 'other' },
        verifiedPrincipal: await assertRuntimeAdmissionActive(input),
      })
    ).rejects.toThrow('Invalid runtime admission');

    // The snapshot expires after its bounded freshness window.
    const expired = await assertRuntimeAdmissionActive(input);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 60_000);
      await expect(
        createRuntimeAuthorizationForAdmission({ ...input, verifiedPrincipal: expired })
      ).rejects.toThrow('Invalid runtime admission');
    } finally {
      vi.useRealTimers();
    }
  });

  it('issues the earlier combined token unless per-destination tokens are requested', async () => {
    const created = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
    });
    const renewed = await renewRuntimeAuthorization({
      ...commonInput,
      authorization: created.authorization,
      audienceMode: 'combined',
    });
    const perDestination = await renewRuntimeAuthorization({
      ...commonInput,
      authorization: created.authorization,
      audienceMode: 'per-destination',
    });

    for (const { tokens } of [created, renewed]) {
      expect(tokens['kilo-gateway']).toBe(tokens['kilo-api']);
      expect(tokens['session-ingest']).toBe(tokens['kilo-api']);
      expect(decodeJwt(tokens['kilo-api']).aud).toEqual([
        'kilo-api',
        'kilo-gateway',
        'session-ingest',
      ]);
    }
    expect(decodeJwt(perDestination.tokens['session-ingest']).aud).toBe('session-ingest');
    await expect(
      renewRuntimeAuthorization({
        ...commonInput,
        authorization: created.authorization,
        audienceMode: 'both' as never,
      })
    ).rejects.toThrow();
  });

  it('renews one destination token, or only checks, after the same live checks', async () => {
    const created = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
    });
    const renewal = { ...commonInput, authorization: created.authorization };
    const single = await renewRuntimeToken({
      ...renewal,
      audienceMode: 'per-destination',
      destination: 'kilo-gateway',
    });
    expect(decodeJwt(single.token).aud).toBe('kilo-gateway');
    const combined = await renewRuntimeToken({ ...renewal, destination: 'kilo-gateway' });
    expect(decodeJwt(combined.token).aud).toEqual(['kilo-api', 'kilo-gateway', 'session-ingest']);
    await expect(checkRuntimeAuthorization(renewal)).resolves.toBeUndefined();

    principals.set('user', { ...principals.get('user')!, apiTokenPepper: 'rotated-pepper' });
    for (const attempt of [
      () => checkRuntimeAuthorization(renewal),
      () => renewRuntimeToken({ ...renewal, destination: 'kilo-api' }),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    }
    const expired = new Date(created.authorization.delegationExpiresAt);
    await expect(checkRuntimeAuthorization({ ...renewal, now: expired })).rejects.toBeInstanceOf(
      RuntimeAuthorizationExpiredError
    );
  });

  it.each([
    { userId: 'user', rotatedUserId: 'user' },
    { userId: 'bot', rotatedUserId: 'bot' },
    { userId: 'bot', rotatedUserId: 'user' },
  ])(
    'preserves explicit null automation peppers for $userId and revokes after $rotatedUserId rotates',
    async ({ userId, rotatedUserId }) => {
      for (const id of ['user', 'bot']) {
        principals.set(id, {
          id,
          apiTokenPepper: null,
          blockedAt: null,
          blockedReason: null,
          isBot: id === 'bot',
        });
      }
      const control = await signModernKiloToken({
        userId,
        pepper: null,
        secret,
        expiresInSeconds: 300,
        audience: 'cloud-agent-next',
        tokenPurpose: 'internal-service',
        credentialExchange: false,
        env: 'production',
        extra: {
          organizationId: 'org',
          runtimeAdmission: {
            source: 'automation',
            authorizationUserId: 'user',
            authorizationPepper: null,
          },
        },
      });
      expect(decodeJwt(control.token)).toMatchObject({
        apiTokenPepper: null,
        tokenPurpose: 'internal-service',
        runtimeAdmission: { source: 'automation', authorizationPepper: null },
      });
      const common = {
        secret,
        connectionString: 'postgres://unused',
        adapters: adapters(),
      };
      const creation = {
        ...common,
        token: control.token,
        resourceKind: 'cloud-agent-next' as const,
        resourceId: 'session',
        organizationId: 'org',
        environment: 'production' as const,
      };
      const created = await createRuntimeAuthorization(creation);
      expect(created.authorization).toMatchObject({
        userId,
        authorizationUserId: 'user',
        bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
        source: { admissionSource: 'automation' },
      });
      const persisted = await unsealRuntimeAuthorization(
        await sealRuntimeAuthorization(created.authorization, secret),
        secret,
        { resourceKind: 'cloud-agent-next', resourceId: 'session', userId, organizationId: 'org' }
      );
      expect(persisted).toEqual(created.authorization);
      const renewed = await renewRuntimeAuthorization({ ...common, authorization: persisted });
      for (const token of [...Object.values(created.tokens), ...Object.values(renewed.tokens)]) {
        expect(decodeJwt(token)).toMatchObject({
          apiTokenPepper: null,
          tokenPurpose: 'delegated-workload',
          runtimeAuthorization: { id: persisted.id, resourceId: 'session' },
        });
      }

      principals.set(rotatedUserId, {
        id: rotatedUserId,
        apiTokenPepper: 'rotated-pepper',
        blockedAt: null,
        blockedReason: null,
        isBot: rotatedUserId === 'bot',
      });
      await expect(createRuntimeAuthorization(creation)).rejects.toThrow(
        'Invalid runtime admission'
      );
      await expect(
        renewRuntimeAuthorization({ ...common, authorization: persisted })
      ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    }
  );

  it('sets a fixed delegation deadline independently of control expiry', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(now);
    const cloudAgent = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission({ expiresInSeconds: 60 })).token,
      now,
    });

    expect(cloudAgent.authorization.delegationExpiresAt).toBe('2026-01-02T00:00:00.000Z');
    for (const token of Object.values(cloudAgent.tokens)) {
      expect(decodeJwt(token).exp).toBe(Date.UTC(2026, 0, 1, 1) / 1000);
    }
  });

  it('accepts a shorter delegation lifetime but never one beyond the resource maximum', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(now);
    const shorter = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission({ expiresInSeconds: 60 })).token,
      lifetimeMs: 5 * 60_000,
      now,
    });
    expect(shorter.authorization.delegationExpiresAt).toBe('2026-01-01T00:05:00.000Z');
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: (await admission({ expiresInSeconds: 60 })).token,
        lifetimeMs: 24 * 60 * 60_000 + 1,
        now,
      })
    ).rejects.toThrow();
  });

  it('caps runtime-token expiration to the positive duration remaining before the deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const created = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
    });
    const renewalTime = new Date('2026-01-01T23:40:00.000Z');
    vi.setSystemTime(renewalTime);

    const renewed = await renewRuntimeAuthorization({
      authorization: created.authorization,
      secret,
      connectionString: 'postgres://unused',
      adapters: adapters(),
      now: renewalTime,
    });

    for (const token of Object.values(renewed.tokens)) {
      expect(decodeJwt(token).exp).toBe(Date.UTC(2026, 0, 2) / 1000);
    }
    expect(renewed.expiresAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('rejects renewal at and after the fixed delegation deadline', async () => {
    vi.useFakeTimers();
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(createdAt);
    const created = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
      now: createdAt,
    });
    const deadline = new Date(created.authorization.delegationExpiresAt);

    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: adapters(),
        now: deadline,
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationExpiredError);
    await expect(
      renewRuntimeAuthorization({
        authorization: created.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: adapters(),
        now: new Date(deadline.getTime() + 1),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationExpiredError);
  });

  it('rejects normal, multi-audience, expired, and mismatched control tokens', async () => {
    const valid = await admission();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: valid.token.replace(/[^.]+$/, 'tampered'),
      })
    ).rejects.toThrow();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: (await admission({ audience: ['cloud-agent-next', 'kilo-api'] })).token,
      })
    ).rejects.toThrow();
    const ordinary = await signModernKiloToken({
      userId: 'user',
      pepper: 'user-pepper',
      secret,
      expiresInSeconds: 300,
      audience: 'cloud-agent-next',
      tokenPurpose: 'human-api',
      credentialExchange: false,
      env: 'production',
    });
    await expect(
      createRuntimeAuthorization({ ...commonInput, token: ordinary.token })
    ).rejects.toThrow();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: (await admission({ audience: 'kilo-gateway' })).token,
      })
    ).rejects.toThrow();
    const expiring = await admission({ expiresInSeconds: 60 });
    vi.setSystemTime(new Date(Date.now() + 61_000));
    await expect(
      createRuntimeAuthorization({ ...commonInput, token: expiring.token })
    ).rejects.toThrow();
  });

  it('rejects admission tokens minted for another environment or without an environment', async () => {
    const foreign = await admission({ env: 'development' });
    await expect(
      createRuntimeAuthorization({ ...commonInput, token: foreign.token })
    ).rejects.toThrow('Invalid runtime admission');
    const absent = await admission({ env: undefined });
    await expect(
      createRuntimeAuthorization({ ...commonInput, token: absent.token })
    ).rejects.toThrow('Invalid runtime admission');
  });

  it('carries the local environment into the record and the issued delegation', async () => {
    const result = await createRuntimeAuthorization({
      ...commonInput,
      environment: 'development',
      token: (await admission({ env: 'development' })).token,
    });
    expect(result.authorization.env).toBe('development');
    for (const token of Object.values(result.tokens)) {
      expect(decodeJwt(token).env).toBe('development');
    }
  });

  it('reports an environment mismatch as its own admission diagnostic', async () => {
    const onAdmissionRejected = vi.fn();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: (await admission({ env: 'development' })).token,
        onAdmissionRejected,
      })
    ).rejects.toThrow('Invalid runtime admission');
    expect(onAdmissionRejected.mock.calls).toEqual([['environment_mismatch']]);
  });

  it('survives a diagnostic that throws', async () => {
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        token: (await admission({ env: 'development' })).token,
        onAdmissionRejected: () => {
          throw new Error('private-logger-error');
        },
      })
    ).rejects.toThrow('Invalid runtime admission');
  });

  it('reports no admission diagnostic for an admitted token', async () => {
    const onAdmissionRejected = vi.fn();
    await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
      onAdmissionRejected,
    });
    expect(onAdmissionRejected).not.toHaveBeenCalled();
  });

  it('refuses an unusable runtime environment input', async () => {
    const control = await admission();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        environment: 'staging' as unknown as 'production',
        token: control.token,
      })
    ).rejects.toThrow();
    await expect(
      createRuntimeAuthorization({
        ...commonInput,
        environment: undefined as unknown as 'production',
        token: control.token,
      })
    ).rejects.toThrow();
  });

  it('binds renewals to current peppers, blocks, and membership identities', async () => {
    const result = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission({ userId: 'bot', source: 'automation' })).token,
    });
    principals.set('bot', {
      id: 'bot',
      apiTokenPepper: 'rotated',
      blockedAt: null,
      blockedReason: null,
      isBot: true,
    });
    await expect(
      renewRuntimeAuthorization({
        authorization: result.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: adapters(),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    principals.set('bot', {
      id: 'bot',
      apiTokenPepper: 'bot-pepper',
      blockedAt: null,
      blockedReason: null,
      isBot: true,
    });
    memberships.set('org:bot', {
      id: 're-added-membership',
      role: 'member',
      organizationDeletedAt: null,
    });
    await expect(
      renewRuntimeAuthorization({
        authorization: result.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: adapters(),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });

  it('reuses one WorkerDb client across binding lookups when no adapters intercept them', async () => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:user`);
    const created = await createRuntimeAuthorization({
      secret,
      connectionString: 'postgres://unused',
      environment: 'production',
      token: (await admission({ deviceSessionId })).token,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId: 'org',
      adapters: adapters(),
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
    const rows = [
      [
        {
          id: 'user',
          apiTokenPepper: 'user-pepper',
          blockedAt: null,
          blockedReason: null,
          isBot: false,
        },
      ],
      [{ id: 'membership-user', role: 'admin', organizationDeletedAt: null }],
      [{ id: deviceSessionId }],
    ];
    const select = vi.fn(() => {
      const result = rows.shift() ?? [];
      const query = {
        from: () => query,
        innerJoin: () => query,
        where: () => Promise.resolve(result),
      };
      return query;
    });
    vi.mocked(getWorkerDb).mockReset();
    vi.mocked(getWorkerDb).mockReturnValue({ select } as unknown as ReturnType<typeof getWorkerDb>);

    await expect(
      renewRuntimeAuthorization({
        secret,
        connectionString: 'postgres://unused',
        authorization: created.authorization,
      })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });

    expect(getWorkerDb).toHaveBeenCalledExactlyOnceWith('postgres://unused');
    expect(select).toHaveBeenCalledTimes(3);
  });
  it('does not create a WorkerDb client when adapters intercept every lookup', async () => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:user`);
    await createRuntimeAuthorization({
      secret,
      connectionString: 'postgres://unused',
      environment: 'production',
      token: (await admission({ deviceSessionId })).token,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId: 'org',
      adapters: adapters(),
    });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('does not create a WorkerDb client for an invalid device session id', async () => {
    const onBindingRejected = vi.fn();
    await expect(
      createRuntimeAuthorization({
        secret,
        connectionString: 'postgres://unused',
        environment: 'production',
        token: (await admission({ deviceSessionId: 'not-a-uuid' })).token,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        organizationId: 'org',
        adapters: adapters(),
        onBindingRejected,
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(onBindingRejected.mock.calls).toEqual([['device_session_inactive']]);
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('binds a device-access delegation to its session and renews only while it is live', async () => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:user`);
    const common = {
      secret,
      connectionString: 'postgres://unused',
      environment: 'production' as const,
    };
    const created = await createRuntimeAuthorization({
      ...common,
      token: (await admission({ deviceSessionId })).token,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId: 'org',
      adapters: adapters(),
    });

    expect(created.authorization.bindings.deviceSessionId).toBe(deviceSessionId);
    await expect(
      renewRuntimeAuthorization({
        ...common,
        authorization: created.authorization,
        adapters: adapters(),
      })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });

    liveDeviceSessions.delete(`${deviceSessionId}:user`);
    const onBindingRejected = vi.fn();
    await expect(
      renewRuntimeAuthorization({
        ...common,
        authorization: created.authorization,
        adapters: adapters(),
        onBindingRejected,
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(onBindingRejected.mock.calls).toEqual([['device_session_inactive']]);
  });

  it('records the session only while the session belongs to the admitted user', async () => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:bot`);
    const common = {
      secret,
      connectionString: 'postgres://unused',
      environment: 'production' as const,
    };

    await expect(
      createRuntimeAuthorization({
        ...common,
        token: (await admission({ deviceSessionId })).token,
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        organizationId: 'org',
        adapters: adapters(),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });

  it('refuses a device-access admission that names no device session', async () => {
    const control = await signModernKiloToken({
      userId: 'user',
      pepper: 'user-pepper',
      secret,
      expiresInSeconds: 300,
      audience: 'cloud-agent-next',
      tokenPurpose: 'device-access',
      credentialExchange: false,
      extra: {
        organizationId: 'org',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: 'user',
          authorizationPepper: 'user-pepper',
        },
      },
    });

    await expect(
      createRuntimeAuthorization({
        token: control.token,
        secret,
        connectionString: 'postgres://unused',
        environment: 'production',
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        organizationId: 'org',
        adapters: adapters(),
      })
    ).rejects.toThrow('Invalid runtime admission');
  });

  it('leaves a human-api delegation unbound and renewable without any device session', async () => {
    const common = {
      secret,
      connectionString: 'postgres://unused',
      environment: 'production' as const,
    };
    const created = await createRuntimeAuthorization({
      ...common,
      token: (await admission()).token,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId: 'org',
      adapters: adapters(),
    });

    expect(created.authorization.bindings).not.toHaveProperty('deviceSessionId');
    await expect(
      renewRuntimeAuthorization({
        ...common,
        authorization: created.authorization,
        adapters: adapters(),
      })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });
  });

  it('keeps a stored record without a device session binding on its own lifetime', async () => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:user`);
    const common = {
      secret,
      connectionString: 'postgres://unused',
      environment: 'production' as const,
    };
    const created = await createRuntimeAuthorization({
      ...common,
      token: (await admission({ deviceSessionId })).token,
      resourceKind: 'cloud-agent-next',
      resourceId: 'session',
      organizationId: 'org',
      adapters: adapters(),
    });
    const { deviceSessionId: _recorded, ...legacyBindings } = created.authorization.bindings;
    const legacy = RuntimeAuthorizationSchema.parse({
      ...created.authorization,
      bindings: legacyBindings,
    });

    liveDeviceSessions.clear();
    await expect(
      renewRuntimeAuthorization({ ...common, authorization: legacy, adapters: adapters() })
    ).resolves.toMatchObject({ expiresAt: expect.any(String) });
  });

  it.each([
    'principal_missing',
    'principal_blocked',
    'pepper_changed',
    'membership_missing',
    'organization_deleted',
    'membership_role_invalid',
    'membership_changed',
    'device_session_inactive',
  ] as const)('reports only the fixed binding reason %s', async reason => {
    const deviceSessionId = crypto.randomUUID();
    liveDeviceSessions.add(`${deviceSessionId}:user`);
    const result = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission({ deviceSessionId })).token,
    });
    const onBindingRejected = vi.fn();
    const failingAdapters: RuntimeAuthorizationAdapters = {
      isDeviceSessionActive: async () => reason !== 'device_session_inactive',
      getPrincipal: async () =>
        reason === 'principal_missing'
          ? null
          : {
              id: 'user',
              apiTokenPepper: reason === 'pepper_changed' ? 'private-new-pepper' : 'user-pepper',
              blockedAt: null,
              blockedReason: reason === 'principal_blocked' ? 'private-block-reason' : null,
              isBot: false,
            },
      getMembership: async () =>
        reason === 'membership_missing'
          ? null
          : {
              id: reason === 'membership_changed' ? 'private-new-membership' : 'membership-user',
              role: reason === 'membership_role_invalid' ? 'private-role' : 'admin',
              organizationDeletedAt: reason === 'organization_deleted' ? '2026-01-01' : null,
            },
    };
    await expect(
      renewRuntimeAuthorization({
        authorization: result.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: failingAdapters,
        onBindingRejected,
      })
    ).rejects.toMatchObject({
      name: 'RuntimeAuthorizationRevokedError',
      message: 'Runtime authorization has been revoked',
    });
    expect(onBindingRejected.mock.calls).toEqual([[reason]]);
    await expect(
      renewRuntimeAuthorization({
        authorization: result.authorization,
        secret,
        connectionString: 'postgres://unused',
        adapters: failingAdapters,
        onBindingRejected: () => {
          throw new Error('private-logger-error');
        },
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });

  it('seals only the exact intended runtime record', async () => {
    const result = await createRuntimeAuthorization({
      ...commonInput,
      token: (await admission()).token,
    });
    const sealed = await sealRuntimeAuthorization(result.authorization, secret);
    await expect(
      unsealRuntimeAuthorization(sealed, secret, {
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        userId: 'user',
        organizationId: 'org',
      })
    ).resolves.toEqual(result.authorization);
    await expect(
      unsealRuntimeAuthorization(sealed, secret, {
        resourceKind: 'cloud-agent-next',
        resourceId: 'other',
        userId: 'user',
        organizationId: 'org',
      })
    ).rejects.toThrow();
    await expect(
      unsealRuntimeAuthorization(`${sealed}x`, secret, {
        resourceKind: 'cloud-agent-next',
        resourceId: 'session',
        userId: 'user',
        organizationId: 'org',
      })
    ).rejects.toThrow();
  });
});
