import { logger } from '../logger.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import type {
  RuntimeAuthorization,
  RuntimeTokenDestination,
  RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
} from '@kilocode/worker-utils/runtime-authorization';
import {
  getRuntimeAuthorizationRecoveryState,
  hasModernRuntimeAuthorization,
  hasRuntimeAuthorizationClaim,
  renewStoredRuntimeAuthorization,
  runtimeTokenAuth,
  runtimeTokenFitsDestination,
  RuntimeTokenDestinationRequiredError,
  tokenHasRuntimeAuthorizationClaim,
} from './runtime-authorization-persistence.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';

const authorization = (
  id: string,
  state: 'active' | 'revoked' = 'active'
): RuntimeAuthorization => ({
  version: 1,
  id,
  resourceKind: 'cloud-agent-next',
  resourceId: 'agent_1',
  userId: 'user_1',
  authorizationUserId: 'user_1',
  organizationId: 'org_1',
  issuedAt: '2026-01-01T00:00:00.000Z',
  delegationExpiresAt: '2026-01-02T00:00:00.000Z',
  state,
  bindings: {
    userPepperDigest: 'a'.repeat(64),
    authorizationPepperDigest: 'b'.repeat(64),
    userMembershipId: 'membership_1',
    authorizationUserMembershipId: 'membership_1',
  },
  source: { admissionSource: 'user' },
});

const metadata = (token?: string, runtimeTokens?: RuntimeTokens): SessionMetadata =>
  ({
    metadataSchemaVersion: 2,
    identity: { sessionId: 'agent_1', userId: 'user_1', orgId: 'org_1' },
    auth: token ? { kilocodeToken: token, ...(runtimeTokens ? { runtimeTokens } : {}) } : {},
    agent: {},
    workspace: {},
    lifecycle: { version: 1, timestamp: 0 },
  }) as SessionMetadata;

/** One token value for every destination, the shape of a combined issuance. */
const sameTokens = (token: string): RuntimeTokens => ({
  'kilo-api': token,
  'kilo-gateway': token,
  'session-ingest': token,
});

const request = {
  destination: 'kilo-api',
} as const;

describe('runtime authorization persistence', () => {
  it('leaves a legacy token without a private record unchanged', async () => {
    const stored = metadata('legacy-token');
    const token = await renewStoredRuntimeAuthorization({
      ...request,
      metadata: stored,
      getAuthorization: async () => undefined,
      putAuthorization: async () => {},
      getMetadata: async () => stored,
      putMetadata: async () => {},
      renew: async () => ({ tokens: sameTokens('renewed-token') }),
    });

    expect(token).toBe('legacy-token');
  });

  it('refuses a destinationless caller holding a reusable combined token', async () => {
    const record = authorization('00000000-0000-4000-8000-000000000013');
    const now = Date.UTC(2026, 0, 1);
    const combined = jwt.sign(
      {
        runtimeAuthorization: { id: record.id },
        aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
        exp: Math.floor((now + 10 * 60_000) / 1000),
      },
      'test-secret',
      { noTimestamp: true }
    );
    const renew = vi.fn();

    await expect(
      renewStoredRuntimeAuthorization({
        metadata: metadata(combined),
        destination: undefined,
        getAuthorization: async () => record,
        putAuthorization: async () => {},
        getMetadata: async () => metadata(combined),
        putMetadata: async () => {},
        renew,
        now,
      })
    ).rejects.toBeInstanceOf(RuntimeTokenDestinationRequiredError);
    expect(renew).not.toHaveBeenCalled();
  });

  it('does not publish a renewal after a newer authorization replaces the record', async () => {
    let record: RuntimeAuthorization = authorization('00000000-0000-4000-8000-000000000001');
    const writes: SessionMetadata[] = [];
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(),
        getAuthorization: async () => record,
        putAuthorization: async value => {
          record = value;
        },
        getMetadata: async () => metadata(),
        putMetadata: async value => {
          writes.push(value);
        },
        renew: async () => {
          record = authorization('00000000-0000-4000-8000-000000000002');
          return { tokens: sameTokens('new-token') };
        },
        now: Date.UTC(2026, 0, 1),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(record.id).toBe('00000000-0000-4000-8000-000000000002');
    expect(writes).toEqual([]);
  });

  it('reuses a matching modern token outside the renewal window', async () => {
    const record = authorization('00000000-0000-4000-8000-000000000005');
    const now = Date.UTC(2026, 0, 1);
    const token = jwt.sign(
      {
        runtimeAuthorization: { id: record.id },
        aud: 'kilo-api',
        exp: Math.floor((now + 10 * 60_000) / 1000),
      },
      'test-secret',
      { noTimestamp: true }
    );
    const renew = vi.fn(async () => ({ tokens: sameTokens('unexpected') }));

    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(token),
        getAuthorization: async () => record,
        putAuthorization: async () => {},
        getMetadata: async () => metadata(token),
        putMetadata: async () => {},
        renew,
        now,
      })
    ).resolves.toBe(token);
    expect(renew).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'near expiry', expiresIn: 5 * 60_000 },
    { label: 'wrong authorization', expiresIn: 10 * 60_000, authorizationId: 'other' },
  ])('renews a modern token at $label', async ({ expiresIn, authorizationId }) => {
    const record = authorization('00000000-0000-4000-8000-000000000006');
    const now = Date.UTC(2026, 0, 1);
    const token = jwt.sign(
      {
        runtimeAuthorization: { id: authorizationId ?? record.id },
        aud: 'kilo-api',
        exp: Math.floor((now + expiresIn) / 1000),
      },
      'test-secret',
      { noTimestamp: true }
    );
    let stored = metadata(token);

    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: stored,
        getAuthorization: async () => record,
        putAuthorization: async () => {},
        getMetadata: async () => stored,
        putMetadata: async value => {
          stored = value;
        },
        renew: async () => ({ tokens: sameTokens('renewed-token') }),
        now,
      })
    ).resolves.toBe('renewed-token');
    expect(stored.auth.kilocodeToken).toBe('renewed-token');
  });

  it('rejects a revoked private authorization before renewal', async () => {
    const record = authorization('00000000-0000-4000-8000-000000000007', 'revoked');
    const renew = vi.fn(async () => ({ tokens: sameTokens('unexpected') }));

    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(),
        getAuthorization: async () => record,
        putAuthorization: async () => {},
        getMetadata: async () => metadata(),
        putMetadata: async () => {},
        renew,
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(renew).not.toHaveBeenCalled();
  });

  it('marks only the matching revoked record and never renews it', async () => {
    let record = authorization('00000000-0000-4000-8000-000000000003');
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(),
        getAuthorization: async () => record,
        putAuthorization: async value => {
          record = value;
        },
        getMetadata: async () => metadata(),
        putMetadata: async () => {},
        renew: async () => {
          throw new RuntimeAuthorizationRevokedError();
        },
        now: Date.UTC(2026, 0, 1),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    expect(record.state).toBe('revoked');
  });

  it('fails closed without revoking the current record at the delegation deadline', async () => {
    let record = {
      ...authorization('00000000-0000-4000-8000-000000000008'),
      delegationExpiresAt: '2026-01-02T00:00:00.000Z',
    };
    const renew = vi.fn(async () => ({ tokens: sameTokens('unexpected') }));

    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(),
        getAuthorization: async () => record,
        putAuthorization: async value => {
          record = value;
        },
        getMetadata: async () => metadata(),
        putMetadata: async () => {},
        renew,
        now: Date.UTC(2026, 0, 2),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationExpiredError);
    expect(record.state).toBe('active');
    expect(renew).not.toHaveBeenCalled();
  });

  it('keeps an active record recoverable when a background renewal observes expiration', async () => {
    let record = authorization('00000000-0000-4000-8000-000000000009');

    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(),
        getAuthorization: async () => record,
        putAuthorization: async value => {
          record = value;
        },
        getMetadata: async () => metadata(),
        putMetadata: async () => {},
        renew: async () => {
          throw new RuntimeAuthorizationExpiredError();
        },
        now: Date.UTC(2026, 0, 1),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationExpiredError);
    expect(record.state).toBe('active');
  });

  it('distinguishes natural expiry from explicit revocation for foreground recovery', async () => {
    const expired = authorization('00000000-0000-4000-8000-000000000010');
    await expect(
      getRuntimeAuthorizationRecoveryState({
        metadata: metadata(),
        getAuthorization: async () => expired,
        now: Date.UTC(2026, 0, 2),
      })
    ).resolves.toEqual({ state: 'expired', id: expired.id });
    await expect(
      getRuntimeAuthorizationRecoveryState({
        metadata: metadata(),
        getAuthorization: async () => ({ ...expired, state: 'revoked' }),
        now: Date.UTC(2026, 0, 2),
      })
    ).resolves.toEqual({ state: 'revoked' });
  });

  it('treats modern-token metadata without a valid private record as revoked', async () => {
    const token = jwt.sign(
      { runtimeAuthorization: { id: '00000000-0000-4000-8000-000000000004' } },
      'test-secret'
    );
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(token),
        getAuthorization: async () => undefined,
        putAuthorization: async () => {},
        getMetadata: async () => metadata(token),
        putMetadata: async () => {},
        renew: async () => ({ tokens: sameTokens('unexpected') }),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });
});

describe('runtimeAuthorization claim detection', () => {
  it('detects claim key presence on objects', () => {
    expect(hasRuntimeAuthorizationClaim(null)).toBe(false);
    expect(hasRuntimeAuthorizationClaim('claim')).toBe(false);
    expect(hasRuntimeAuthorizationClaim({})).toBe(false);
    expect(hasRuntimeAuthorizationClaim({ runtimeAuthorization: undefined })).toBe(true);
    expect(hasRuntimeAuthorizationClaim({ runtimeAuthorization: null })).toBe(true);
    expect(hasRuntimeAuthorizationClaim({ runtimeAuthorization: { id: 'id_1' } })).toBe(true);
    expect(tokenHasRuntimeAuthorizationClaim(undefined)).toBe(false);
  });

  it('treats absent and object claims consistently', async () => {
    expect(tokenHasRuntimeAuthorizationClaim('legacy-token')).toBe(false);
    expect(hasModernRuntimeAuthorization(metadata('legacy-token'))).toBe(false);
    await expect(
      getRuntimeAuthorizationRecoveryState({
        metadata: metadata('legacy-token'),
        getAuthorization: async () => undefined,
      })
    ).resolves.toEqual({ state: 'legacy' });

    const token = jwt.sign({ runtimeAuthorization: { id: 'id_1' } }, 'test-secret');
    expect(tokenHasRuntimeAuthorizationClaim(token)).toBe(true);
    expect(hasModernRuntimeAuthorization(metadata(token))).toBe(true);
    await expect(
      getRuntimeAuthorizationRecoveryState({
        metadata: metadata(token),
        getAuthorization: async () => undefined,
      })
    ).resolves.toEqual({ state: 'revoked' });
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata(token),
        getAuthorization: async () => undefined,
        putAuthorization: async () => {},
        getMetadata: async () => metadata(token),
        putMetadata: async () => {},
        renew: async () => ({ tokens: sameTokens('unexpected') }),
      })
    ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
  });

  it.each([null, 'claim', true])(
    'fails closed for a malformed %s runtimeAuthorization claim',
    async value => {
      const token = jwt.sign({ runtimeAuthorization: value }, 'test-secret');
      const stored = metadata(token);
      expect(tokenHasRuntimeAuthorizationClaim(token)).toBe(true);
      expect(hasModernRuntimeAuthorization(stored)).toBe(true);
      await expect(
        getRuntimeAuthorizationRecoveryState({
          metadata: stored,
          getAuthorization: async () => undefined,
        })
      ).resolves.toEqual({ state: 'revoked' });
      await expect(
        renewStoredRuntimeAuthorization({
          ...request,
          metadata: stored,
          getAuthorization: async () => undefined,
          putAuthorization: async () => {},
          getMetadata: async () => stored,
          putMetadata: async () => {},
          renew: async () => ({ tokens: sameTokens('unexpected') }),
        })
      ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
    }
  );
});

describe('per-destination runtime tokens', () => {
  const record = authorization('00000000-0000-4000-8000-000000000020');
  const now = Date.UTC(2026, 0, 1);
  const destinations = ['kilo-api', 'kilo-gateway', 'session-ingest'] as const;
  const combinedAudience = [...destinations];
  // A token at 30 minutes is within its normal validity; one at 4 minutes is due for renewal.
  const signed = (aud: string | string[] | undefined, expiresInMs = 30 * 60_000) =>
    jwt.sign(
      {
        runtimeAuthorization: { id: record.id },
        ...(aud === undefined ? {} : { aud }),
        exp: Math.floor((now + expiresInMs) / 1000),
      },
      'test-secret',
      { noTimestamp: true }
    );
  const dueMs = 4 * 60_000;
  const perDestinationTokens = (): RuntimeTokens => ({
    'kilo-api': signed('kilo-api'),
    'kilo-gateway': signed('kilo-gateway'),
    'session-ingest': signed('session-ingest'),
  });

  async function serve(input: {
    stored: SessionMetadata;
    destination: RuntimeTokenDestination | undefined;
    renewed?: RuntimeTokens;
    authorization?: RuntimeAuthorization;
  }) {
    let stored = input.stored;
    const renew = vi.fn(async () => ({ tokens: input.renewed ?? perDestinationTokens() }));
    const token = await renewStoredRuntimeAuthorization({
      metadata: stored,
      destination: input.destination,
      getAuthorization: async () => input.authorization ?? record,
      putAuthorization: async () => {},
      getMetadata: async () => stored,
      putMetadata: async value => {
        stored = value;
      },
      renew,
      now,
    });
    return { token, renew, stored };
  }

  it('serves each destination only its own stored token', async () => {
    const tokens = perDestinationTokens();
    for (const destination of destinations) {
      const result = await serve({
        stored: metadata(tokens['kilo-api'], tokens),
        destination,
      });
      expect(result.token).toBe(tokens[destination]);
      expect(result.renew).not.toHaveBeenCalled();
      expect(runtimeTokenFitsDestination(tokens[destination], destination)).toBe(true);
      for (const other of destinations.filter(value => value !== destination)) {
        expect(runtimeTokenFitsDestination(tokens[destination], other)).toBe(false);
      }
    }
  });

  it('does not renew a legacy combined token for an explicit destination before its due renewal', async () => {
    const combined = signed(combinedAudience);
    for (const destination of destinations) {
      const result = await serve({ stored: metadata(combined), destination });
      expect(result.token).toBe(combined);
      expect(result.renew).not.toHaveBeenCalled();
    }
  });

  it('renews a legacy combined token into per-destination tokens at its due renewal', async () => {
    const renewed = perDestinationTokens();
    const result = await serve({
      stored: metadata(signed(combinedAudience, dueMs)),
      destination: 'kilo-gateway',
      renewed,
    });
    expect(result.renew).toHaveBeenCalledExactlyOnceWith(record);
    expect(result.token).toBe(renewed['kilo-gateway']);
    expect(result.stored.auth).toEqual({
      kilocodeToken: renewed['kilo-api'],
      runtimeTokens: renewed,
    });
  });

  it('renews due per-destination tokens and keeps the kilo-api token in kilocodeToken', async () => {
    const tokens: RuntimeTokens = {
      'kilo-api': signed('kilo-api', dueMs),
      'kilo-gateway': signed('kilo-gateway', dueMs),
      'session-ingest': signed('session-ingest', dueMs),
    };
    const renewed = perDestinationTokens();
    const result = await serve({
      stored: metadata(tokens['kilo-api'], tokens),
      destination: 'session-ingest',
      renewed,
    });
    expect(result.renew).toHaveBeenCalledExactlyOnceWith(record);
    expect(result.token).toBe(renewed['session-ingest']);
    expect(result.stored.auth).toEqual({
      kilocodeToken: renewed['kilo-api'],
      runtimeTokens: renewed,
    });
  });

  it.each([
    ['another destination', 'kilo-api'],
    ['a subset', ['kilo-api', 'kilo-gateway']],
    ['a reordered claim', ['kilo-gateway', 'kilo-api', 'session-ingest']],
    ['no audience', undefined],
  ])('renews instead of serving a stored token with %s', async (_label, aud) => {
    const tokens = { ...perDestinationTokens(), 'kilo-gateway': signed(aud) };
    const renewed = perDestinationTokens();
    const result = await serve({
      stored: metadata(tokens['kilo-api'], tokens),
      destination: 'kilo-gateway',
      renewed,
    });
    expect(result.renew).toHaveBeenCalledTimes(1);
    expect(result.token).toBe(renewed['kilo-gateway']);
  });

  it.each([
    ['a reusable combined token', () => metadata(signed(combinedAudience))],
    ['a combined token due for renewal', () => metadata(signed(combinedAudience, dueMs))],
    [
      'per-destination tokens',
      () => {
        const tokens = perDestinationTokens();
        return metadata(tokens['kilo-api'], tokens);
      },
    ],
  ])(
    'refuses a caller without a destination holding %s, even a reusable one',
    async (_label, stored) => {
      const renew = vi.fn();
      const refused = renewStoredRuntimeAuthorization({
        metadata: stored(),
        destination: undefined,
        getAuthorization: async () => record,
        putAuthorization: async () => {},
        getMetadata: async () => stored(),
        putMetadata: async () => {},
        renew,
        now,
      });
      await expect(refused).rejects.toBeInstanceOf(RuntimeTokenDestinationRequiredError);
      await expect(refused).rejects.toThrow('Runtime token destination required');
      expect(renew).not.toHaveBeenCalled();
    }
  );

  it('keeps a legacy session without a destination unchanged', async () => {
    const stored = metadata('legacy-token');
    await expect(
      renewStoredRuntimeAuthorization({
        metadata: stored,
        destination: undefined,
        getAuthorization: async () => undefined,
        putAuthorization: async () => {},
        getMetadata: async () => stored,
        putMetadata: async () => {},
        renew: async () => ({ tokens: sameTokens('unexpected') }),
      })
    ).resolves.toBe('legacy-token');
  });

  it('checks revocation and the delegation deadline before refusing or reusing a token', async () => {
    const tokens = perDestinationTokens();
    for (const stored of [
      metadata(tokens['kilo-api'], tokens),
      metadata(signed(combinedAudience)),
    ]) {
      for (const destination of ['kilo-api', undefined] as const) {
        await expect(
          serve({
            stored,
            destination,
            authorization: { ...record, state: 'revoked' },
          })
        ).rejects.toBeInstanceOf(RuntimeAuthorizationRevokedError);
        await expect(
          serve({
            stored,
            destination,
            authorization: {
              ...record,
              issuedAt: new Date(now - 60 * 60_000).toISOString(),
              delegationExpiresAt: new Date(now).toISOString(),
            },
          })
        ).rejects.toBeInstanceOf(RuntimeAuthorizationExpiredError);
      }
    }
  });

  it('stores per-destination tokens alongside the kilo-api credential', () => {
    expect(runtimeTokenAuth(sameTokens('combined'))).toEqual({
      kilocodeToken: 'combined',
      runtimeTokens: sameTokens('combined'),
    });
    const tokens = perDestinationTokens();
    expect(runtimeTokenAuth(tokens)).toEqual({
      kilocodeToken: tokens['kilo-api'],
      runtimeTokens: tokens,
    });
  });

  it('lets the proxy send a token only where its audience can be accepted', () => {
    const combined = signed(combinedAudience);
    for (const destination of destinations) {
      expect(runtimeTokenFitsDestination(combined, destination)).toBe(true);
    }
    expect(runtimeTokenFitsDestination(signed('cloud-agent-next'), 'kilo-api')).toBe(false);
    expect(runtimeTokenFitsDestination(signed(['kilo-gateway']), 'kilo-api')).toBe(false);
    // No readable audience: the destination's own verifier decides, as before.
    expect(runtimeTokenFitsDestination(signed(undefined), 'kilo-api')).toBe(true);
    expect(runtimeTokenFitsDestination('not-a-jwt', 'kilo-api')).toBe(true);
  });
});

describe('runtime authorization diagnostics', () => {
  afterEach(() => vi.restoreAllMocks());
  it('still persists revocation and preserves the error when logging throws', async () => {
    vi.spyOn(logger, 'withFields').mockImplementation(() => {
      throw new Error('private-logger-error');
    });
    const record = authorization('00000000-0000-4000-8000-000000000011');
    const putAuthorization = vi.fn();
    const error = new RuntimeAuthorizationRevokedError();
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        metadata: metadata('private-token'),
        getAuthorization: async () => record,
        putAuthorization,
        getMetadata: async () => metadata(),
        putMetadata: async () => {},
        renew: async () => {
          throw error;
        },
        now: Date.UTC(2026, 0, 1),
      })
    ).rejects.toBe(error);
    expect(putAuthorization).toHaveBeenCalledWith({ ...record, state: 'revoked' });
  });

  it.each(['revoked', 'expired', 'transient', 'metadata_changed'] as const)(
    'reports %s without exposing renewal secrets and preserves storage behavior',
    async kind => {
      const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      let record = authorization('00000000-0000-4000-8000-000000000011');
      const stored = metadata('private-token');
      const error =
        kind === 'revoked'
          ? new RuntimeAuthorizationRevokedError()
          : kind === 'expired'
            ? new RuntimeAuthorizationExpiredError()
            : new Error('private-error');
      await expect(
        renewStoredRuntimeAuthorization({
          ...request,
          metadata: stored,
          getAuthorization: async () => record,
          putAuthorization: async value => {
            record = value;
          },
          getMetadata: async () => (kind === 'metadata_changed' ? null : stored),
          putMetadata: async () => {},
          renew: async () => {
            if (kind === 'metadata_changed') return { tokens: sameTokens('private-renewed-token') };
            throw error;
          },
          now: Date.UTC(2026, 0, 1),
        })
      ).rejects.toThrow(
        kind === 'metadata_changed' ? 'Runtime authorization has been revoked' : error.message
      );
      const reason = {
        revoked: 'renewal_revoked',
        expired: 'delegation_expired',
        transient: 'renewal_failed',
        metadata_changed: 'post_renewal_state_changed',
      }[kind];
      const revoked = kind === 'revoked' || kind === 'metadata_changed';
      expect(fields.mock.calls).toEqual([
        [{ sessionId: 'agent_1', stage: 'renewal', reason }],
        ...(revoked
          ? [[{ sessionId: 'agent_1', stage: 'renewal', reason: 'revocation_persisted' }]]
          : []),
      ]);
      expect(record.state).toBe(revoked ? 'revoked' : 'active');
      expect(JSON.stringify(fields.mock.calls)).not.toContain('private-');
      expect(JSON.stringify(fields.mock.calls)).not.toContain(record.bindings.userPepperDigest);
    }
  );
  it('reports a missing destination once as a permanent refusal without renewing', async () => {
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const record = authorization('00000000-0000-4000-8000-000000000012');
    const token = jwt.sign(
      {
        runtimeAuthorization: { id: record.id },
        aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
        exp: Math.floor((Date.UTC(2026, 0, 1) + 30 * 60_000) / 1000),
      },
      'private-secret',
      { noTimestamp: true }
    );
    const putAuthorization = vi.fn();
    const renew = vi.fn();
    await expect(
      renewStoredRuntimeAuthorization({
        ...request,
        destination: undefined,
        metadata: metadata(token),
        getAuthorization: async () => record,
        putAuthorization,
        getMetadata: async () => metadata(token),
        putMetadata: async () => {},
        renew,
        now: Date.UTC(2026, 0, 1),
      })
    ).rejects.toBeInstanceOf(RuntimeTokenDestinationRequiredError);
    expect(fields.mock.calls).toEqual([
      [{ sessionId: 'agent_1', stage: 'renewal', reason: 'destination_required' }],
    ]);
    expect(JSON.stringify(fields.mock.calls)).not.toContain('private-');
    expect(putAuthorization).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });

  it.each(['invalid', 'revoked'] as const)('distinguishes %s stored recovery state', async kind => {
    const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const token = jwt.sign({ runtimeAuthorization: { id: 'private-claim' } }, 'private-secret');
    await expect(
      getRuntimeAuthorizationRecoveryState({
        metadata: metadata(token),
        getAuthorization: async () =>
          kind === 'invalid'
            ? { private: 'private-record' }
            : authorization('00000000-0000-4000-8000-000000000011', 'revoked'),
      })
    ).resolves.toEqual({ state: 'revoked' });
    expect(fields.mock.calls).toEqual([
      [{ sessionId: 'agent_1', stage: 'recovery_state', reason: `stored_authorization_${kind}` }],
    ]);
  });
});
