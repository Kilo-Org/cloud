import { testSts } from './sts-test-fixture';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type * as DbClientModule from '@kilocode/db/client';
import { getWorkerDb } from '@kilocode/db/client';
import {
  platform_integrations,
  platform_oauth_credentials,
  oauth_refresh_exchange_leases,
} from '@kilocode/db/schema';
import { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import { buildGitLabOAuthCredentialAad } from '@kilocode/worker-utils/gitlab-credential';
import {
  GitLabOAuthCredentialRefresher,
  buildGitLabOAuthRefreshPrecheckQuery,
  buildGitLabOAuthRefreshRowQuery,
  buildLiveGitLabOAuthParentCondition,
} from './gitlab-oauth-credential-refresher.js';
import { fakeKmsBinding } from './kms-test-fixture';

const { getWorkerDbMock } = vi.hoisted(() => ({ getWorkerDbMock: vi.fn() }));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    getWorkerDb: (connectionString: string, options?: unknown) => {
      if (connectionString === 'postgres://query-builder') {
        return actual.getWorkerDb(connectionString);
      }
      return getWorkerDbMock(connectionString, options);
    },
  };
});

function chainableSelectMock(resolveLimit: () => Promise<unknown[]>) {
  const query: Record<string, unknown> = {};
  query.from = vi.fn(() => query);
  query.innerJoin = vi.fn(() => query);
  query.leftJoin = vi.fn(() => query);
  query.where = vi.fn(() => query);
  query.limit = vi.fn(resolveLimit);
  return vi.fn(() => query);
}

function refreshInput() {
  return {
    actor: { userId: 'user-1' },
    owner: { type: 'user' as const, id: 'user-1' },
    parent: {
      integrationId: 'integration-1',
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      providerBaseUrl: 'https://gitlab.example.com',
    },
    credential: {
      id: 'credential-1',
      platform_integration_id: 'integration-1',
      authorized_by_user_id: 'user-1',
      provider_subject_id: '123',
      provider_subject_login: 'octocat',
      provider_base_url: 'https://gitlab.example.com',
      access_token_encrypted: 'encrypted-access',
      access_token_expires_at: '2020-01-01T00:00:00.000Z',
      refresh_token_encrypted: 'encrypted-refresh',
      refresh_token_expires_at: null,
      oauth_client_secret_encrypted: null as string | null,
      credential_version: 1,
      revoked_at: null as string | null,
      revocation_reason: null,
      last_used_at: null,
      created_at: '2026-07-13T12:00:00.000Z',
      updated_at: '2026-07-13T12:00:00.000Z',
    },
  };
}

function loadedRow(
  input: ReturnType<typeof refreshInput> | ReturnType<typeof orgRefreshInput>,
  overrides: {
    credential?: Partial<ReturnType<typeof refreshInput>['credential']>;
    metadata?: Record<string, unknown>;
    suspendedAt?: string | null;
    authInvalidAt?: string | null;
    ownedByUserId?: string | null;
    ownedByOrganizationId?: string | null;
    organizationId?: string | null;
    organizationDeletedAt?: string | null;
    membershipId?: string | null;
    userBlockedAt?: string | null;
    userBlockedReason?: string | null;
  } = {}
) {
  const isOrg = input.owner.type === 'org';
  return {
    credential: { ...input.credential, ...overrides.credential },
    integrationId: input.parent.integrationId,
    platform: 'gitlab',
    integrationType: 'oauth',
    integrationStatus: 'active',
    suspendedAt: overrides.suspendedAt ?? null,
    authInvalidAt: overrides.authInvalidAt ?? null,
    ownedByUserId:
      overrides.ownedByUserId !== undefined
        ? overrides.ownedByUserId
        : isOrg
          ? null
          : input.owner.id,
    ownedByOrganizationId:
      overrides.ownedByOrganizationId !== undefined
        ? overrides.ownedByOrganizationId
        : isOrg
          ? input.owner.id
          : null,
    organizationId:
      overrides.organizationId !== undefined
        ? overrides.organizationId
        : isOrg
          ? input.owner.id
          : null,
    organizationDeletedAt: overrides.organizationDeletedAt ?? null,
    membershipId:
      overrides.membershipId !== undefined ? overrides.membershipId : isOrg ? 'membership-1' : null,
    userBlockedAt: overrides.userBlockedAt ?? null,
    userBlockedReason: overrides.userBlockedReason ?? null,
    accountId: '123',
    accountLogin: 'octocat',
    metadata: { gitlab_instance_url: 'https://gitlab.example.com', ...overrides.metadata },
  };
}

function orgRefreshInput() {
  const base = refreshInput();
  const orgId = '123e4567-e89b-12d3-a456-426614174022';
  return {
    ...base,
    actor: { userId: 'user-1', orgId },
    owner: { type: 'org' as const, id: orgId },
    parent: {
      ...base.parent,
      ownedByUserId: null,
      ownedByOrganizationId: orgId,
    },
  };
}

/**
 * Lease stubs for fakes that do not model refresh leases: the claim is granted
 * and the release reports that this attempt still held it.
 */
function grantedLeaseStubs() {
  return {
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(async () => [{ attemptId: values.attempt_id as string }]),
        })),
      })),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [{ credentialId: 'credential-1' }]),
      })),
    })),
  };
}

/**
 * Fake worker database that serves one row per `select()` call in order and
 * records whether a transaction is open, so a test can assert the provider
 * call never runs inside one.
 */
function installDatabase(rows: Array<Record<string, unknown> | undefined>) {
  // A single row models a credential that does not change across reads; several
  // rows are served in order so a test can model a row that another request
  // rotated between two reads.
  const state = {
    depth: 0,
    transactions: 0,
    selectCount: 0,
    credentialUpdates: [] as Record<string, unknown>[],
    integrationUpdates: [] as Record<string, unknown>[],
    leases: new Map<string, string>(),
    leaseClaims: 0,
    releaseDenied: false,
  };
  const resolveSelect = async () => {
    let row: Record<string, unknown> | undefined;
    if (rows.length === 1) {
      row = rows[0];
    } else {
      row = rows[state.selectCount];
      state.selectCount += 1;
    }
    if (row === undefined) return [];
    const credential = row.credential as { id?: string } | undefined;
    const hasLiveLease = credential?.id ? state.leases.has(credential.id) : false;
    return [{ ...row, hasLiveLease }];
  };
  const select = chainableSelectMock(resolveSelect);
  const tx = {
    execute: vi.fn(async () => {
      if (state.depth !== 1) throw new Error('advisory lock taken outside a transaction');
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: Record<string, unknown>) => ({
        onConflictDoUpdate: vi.fn(() => ({
          returning: vi.fn(async () => {
            if (table !== oauth_refresh_exchange_leases) throw new Error('Unexpected table');
            state.leaseClaims += 1;
            const credentialId = values.platform_oauth_credential_id as string;
            const attemptId = values.attempt_id as string;
            if (state.leases.has(credentialId)) return [];
            state.leases.set(credentialId, attemptId);
            return [{ attemptId }];
          }),
        })),
      })),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => {
          if (table !== oauth_refresh_exchange_leases) throw new Error('Unexpected table');
          if (state.releaseDenied) return [];
          const credentialIds = [...state.leases.keys()];
          state.leases.clear();
          return credentialIds.map(credentialId => ({ credentialId }));
        }),
      })),
    })),
    select,
    update: vi.fn((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(() => {
          if (table === platform_integrations) {
            state.integrationUpdates.push(values);
            return { returning: vi.fn(async () => [{ id: 'integration-1' }]) };
          }
          if (table === platform_oauth_credentials) {
            state.credentialUpdates.push(values);
            return { returning: vi.fn(async () => [{ id: 'credential-1' }]) };
          }
          throw new Error('Unexpected table');
        }),
      })),
    })),
  };
  getWorkerDbMock.mockReturnValue({
    select,
    transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => {
      state.depth += 1;
      state.transactions += 1;
      try {
        return await callback(tx);
      } finally {
        state.depth -= 1;
      }
    },
  });
  return state;
}

const NEW_ENVELOPES: Record<string, string> = {
  access: 'new-access-envelope',
  refresh: 'new-refresh-envelope',
  'oauth-client-secret': 'new-client-secret-envelope',
};

/** Prepared seals that answer each kind with a fixed envelope, standing in for KMS or RSA. */
function stubSeals(crypto: GitLabCredentialCrypto) {
  const seal = vi.fn(async (kind: string, _plaintext: string) => NEW_ENVELOPES[kind] ?? kind);
  const wipe = vi.fn();
  const prepareSeals = vi.spyOn(crypto, 'prepareSeals').mockImplementation(async ({ aads }) => ({
    status: 'available' as const,
    seals: { aads, seal, wipe },
  }));
  return { prepareSeals, seal, wipe };
}

function refreshedTokenResponse() {
  return Response.json({
    access_token: 'new-access-token',
    refresh_token: 'new-refresh-token',
    token_type: 'Bearer',
    expires_in: 3600,
    created_at: 1_784_118_000,
    scope: 'api read_user',
  });
}

type PrecheckBailoutCase = {
  rows: Array<Record<string, unknown> | undefined>;
  liveLease?: boolean;
  expected: 'reconnect_required' | 'temporarily_unavailable';
};

describe('GitLabOAuthCredentialRefresher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies missing database configuration as temporary unavailability', async () => {
    await expect(new GitLabOAuthCredentialRefresher({}).refresh(refreshInput())).resolves.toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('rejects a replacement credential row even when its version matches the candidate', async () => {
    const input = refreshInput();
    const loaded = {
      credential: {
        ...input.credential,
        id: 'replacement-credential',
        access_token_expires_at: '2099-01-01T00:00:00.000Z',
      },
      integrationId: input.parent.integrationId,
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      suspendedAt: null,
      authInvalidAt: null,
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      organizationId: null,
      organizationDeletedAt: null,
      membershipId: null,
      userBlockedAt: null,
      userBlockedReason: null,
      accountId: '123',
      accountLogin: 'octocat',
      metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
    };
    const select = chainableSelectMock(async () => [loaded]);
    const tx = {
      execute: vi.fn(),
      ...grantedLeaseStubs(),
      select,
    };
    getWorkerDbMock.mockReturnValue({
      select,
      transaction: (callback: (transaction: typeof tx) => unknown) => callback(tx),
    });

    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);

    await expect(
      new GitLabOAuthCredentialRefresher(
        { HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive },
        { crypto }
      ).refresh(input)
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refreshes encrypted credentials without rewriting plaintext', async () => {
    const input = refreshInput();
    const loaded = {
      credential: input.credential,
      integrationId: input.parent.integrationId,
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      suspendedAt: null,
      authInvalidAt: null,
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      organizationId: null,
      organizationDeletedAt: null,
      membershipId: null,
      userBlockedAt: null,
      userBlockedReason: null,
      accountId: '123',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'old-plaintext-access',
        refresh_token: 'old-plaintext-refresh',
        gitlab_instance_url: 'https://gitlab.example.com',
      },
    };
    const integrationUpdates: Record<string, unknown>[] = [];
    const credentialUpdates: Record<string, unknown>[] = [];
    const select = chainableSelectMock(async () => [loaded]);
    const tx = {
      execute: vi.fn(),
      ...grantedLeaseStubs(),
      select,
      update: vi.fn((table: unknown) => ({
        set: vi.fn((values: Record<string, unknown>) => ({
          where: vi.fn(() => {
            if (table === platform_integrations) {
              integrationUpdates.push(values);
              return { returning: vi.fn().mockResolvedValue([{ id: input.parent.integrationId }]) };
            }
            if (table === platform_oauth_credentials) {
              credentialUpdates.push(values);
              return { returning: vi.fn().mockResolvedValue([{ id: input.credential.id }]) };
            }
            throw new Error('Unexpected table');
          }),
        })),
      })),
    };
    getWorkerDbMock.mockReturnValue({
      select,
      transaction: (callback: (transaction: typeof tx) => unknown) => callback(tx),
    });
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn().mockResolvedValue(
            Response.json({
              access_token: 'new-access-token',
              refresh_token: 'new-refresh-token',
              token_type: 'Bearer',
              expires_in: 3600,
              created_at: 1_784_118_000,
              scope: 'api read_user',
            })
          ),
        }
      ).refresh(input)
    ).resolves.toEqual({
      status: 'available',
      token: 'new-access-token',
      credentialVersion: 2,
    });
    expect(integrationUpdates).toEqual([
      expect.objectContaining({ integration_type: 'oauth', scopes: ['api', 'read_user'] }),
    ]);
    expect(integrationUpdates[0]).not.toHaveProperty('metadata');
    expect(credentialUpdates[0]).not.toHaveProperty('oauth_client_secret_encrypted');
  });

  it('re-encrypts a custom OAuth client secret with the next credential version', async () => {
    const baseInput = refreshInput();
    const input = {
      ...baseInput,
      credential: {
        ...baseInput.credential,
        oauth_client_secret_encrypted: 'encrypted-client-secret',
      },
    };
    const loaded = {
      credential: input.credential,
      integrationId: input.parent.integrationId,
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      suspendedAt: null,
      authInvalidAt: null,
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      organizationId: null,
      organizationDeletedAt: null,
      membershipId: null,
      userBlockedAt: null,
      userBlockedReason: null,
      accountId: '123',
      accountLogin: 'octocat',
      metadata: {
        client_id: 'custom-client-id',
        gitlab_instance_url: 'https://gitlab.example.com',
      },
    };
    const credentialUpdates: Record<string, unknown>[] = [];
    const select = chainableSelectMock(async () => [loaded]);
    const tx = {
      execute: vi.fn(),
      ...grantedLeaseStubs(),
      select,
      update: vi.fn((table: unknown) => ({
        set: vi.fn((values: Record<string, unknown>) => ({
          where: vi.fn(() => {
            if (table === platform_integrations) {
              return { returning: vi.fn().mockResolvedValue([{ id: input.parent.integrationId }]) };
            }
            if (table === platform_oauth_credentials) {
              credentialUpdates.push(values);
              return { returning: vi.fn().mockResolvedValue([{ id: input.credential.id }]) };
            }
            throw new Error('Unexpected table');
          }),
        })),
      })),
    };
    getWorkerDbMock.mockReturnValue({
      select,
      transaction: (callback: (transaction: typeof tx) => unknown) => callback(tx),
    });
    const crypto = new GitLabCredentialCrypto({});
    vi.spyOn(crypto, 'decrypt')
      .mockResolvedValueOnce({ status: 'available', token: 'refresh-token' })
      .mockResolvedValueOnce({ status: 'available', token: 'custom-client-secret' });
    const { prepareSeals, seal } = stubSeals(crypto);

    await expect(
      new GitLabOAuthCredentialRefresher(
        { HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn().mockResolvedValue(
            Response.json({
              access_token: 'new-access-token',
              refresh_token: 'new-refresh-token',
              token_type: 'Bearer',
              expires_in: 3600,
              created_at: 1_784_118_000,
              scope: 'api read_user',
            })
          ),
        }
      ).refresh(input)
    ).resolves.toEqual({
      status: 'available',
      token: 'new-access-token',
      credentialVersion: 2,
    });

    const aads = prepareSeals.mock.calls[0]?.[0].aads ?? {};
    expect(Object.keys(aads)).toEqual(['access', 'refresh', 'oauth-client-secret']);
    expect(aads['oauth-client-secret']).toContain('"credentialVersion":2');
    expect(aads['oauth-client-secret']).toContain('"kind":"oauth-client-secret"');
    expect(seal).toHaveBeenCalledTimes(3);
    expect(seal).toHaveBeenCalledWith('oauth-client-secret', 'custom-client-secret');
    expect(credentialUpdates).toEqual([
      expect.objectContaining({
        access_token_encrypted: 'new-access-envelope',
        refresh_token_encrypted: 'new-refresh-envelope',
        oauth_client_secret_encrypted: 'new-client-secret-envelope',
        credential_version: 2,
      }),
    ]);
  });

  it('persists a refreshed credential after a single bounded token request', async () => {
    const input = refreshInput();
    const row = loadedRow(input);
    const state = installDatabase([row]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    const depthDuringCall: number[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      depthDuringCall.push(state.depth);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return refreshedTokenResponse();
    });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'new-access-token', credentialVersion: 2 });
    expect(depthDuringCall).toEqual([0]);
    expect(state.depth).toBe(0);
  });

  it('never posts the client secret to a private instance address', async () => {
    const instanceUrl = 'https://10.0.0.5';
    const base = refreshInput();
    const input = {
      ...base,
      parent: { ...base.parent, providerBaseUrl: instanceUrl },
      credential: { ...base.credential, provider_base_url: instanceUrl },
    };
    const state = installDatabase([
      loadedRow(input, { metadata: { gitlab_instance_url: instanceUrl } }),
    ]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    const fetchMock = vi.fn(async () => refreshedTokenResponse());

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.credentialUpdates).toEqual([]);
    // The exchange lease is released, so the next attempt is not locked out.
    expect(state.leases.size).toBe(0);
  });

  it('classifies an unanswered token request as temporary unavailability', async () => {
    const input = refreshInput();
    const row = loadedRow(input);
    const state = installDatabase([row]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController();
      controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      return controller.signal;
    });
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      const signal = init?.signal;
      if (!signal) {
        reject(new Error('missing signal'));
      } else if (signal.aborted) {
        reject(signal.reason);
      } else {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }
      return promise;
    });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
    expect(state.depth).toBe(0);
  });

  it('returns the concurrent winner when another refresh commits first', async () => {
    const input = refreshInput();
    const candidate = loadedRow(input);
    const winner = loadedRow(input, {
      credential: {
        credential_version: 2,
        access_token_encrypted: 'winner-envelope',
        access_token_expires_at: '2026-07-13T13:00:00.000Z',
      },
    });
    const state = installDatabase([candidate, candidate, winner]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    // Every unwrap answers the winner's token: the candidate's secrets are opened before
    // the lease, and the winner's access token after the transaction.
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({
      status: 'available',
      token: 'winner-token',
    });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => refreshedTokenResponse()) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'winner-token', credentialVersion: 2 });
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
  });

  it('takes the lease only after re-reading the row it will exchange', async () => {
    // The claim can wait behind a holder that commits before releasing, so the
    // attempt must re-read the credential after it holds the lease: a row whose
    // version moved during the wait is answered from storage, never exchanged.
    const input = refreshInput();
    const candidate = loadedRow(input);
    const winner = loadedRow(input, {
      credential: {
        credential_version: 2,
        access_token_encrypted: 'winner-envelope',
        access_token_expires_at: '2026-07-13T13:00:00.000Z',
      },
    });
    const state = installDatabase([candidate, candidate, winner]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({
      status: 'available',
      token: 'winner-token',
    });
    const fetchMock = vi.fn();

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'winner-token', credentialVersion: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.credentialUpdates).toEqual([]);
    expect(state.leases.size).toBe(0);
  });

  it('revokes the credential when the instance rejects the refresh token', async () => {
    const input = refreshInput();
    const row = loadedRow(input);
    const state = installDatabase([row]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(
            async () =>
              new Response(JSON.stringify({ error: 'invalid_grant' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              })
          ) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(state.credentialUpdates).toEqual([
      expect.objectContaining({
        revoked_at: '2026-07-13T12:00:00.000Z',
        revocation_reason: 'refresh_token_rejected',
      }),
    ]);
  });

  it.each([
    ['non-numeric', 'not-a-length'],
    ['oversized', String(64_001)],
  ])('cancels the response body for %s Content-Length', async (_label, contentLength) => {
    const input = refreshInput();
    const state = installDatabase([loadedRow(input)]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({
      status: 'available',
      token: String(input.credential.refresh_token_encrypted),
    });
    const cancel = vi.fn(async () => {});
    const response = {
      headers: new Headers({ 'Content-Length': contentLength }),
      body: { cancel },
    } as unknown as Response;

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-fixture-value-for-request-signing',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'synthetic-value' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => response) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
    expect(state.leases.size).toBe(0);
  });

  it.each([
    [
      'throws synchronously',
      () => {
        throw new Error('cancel failed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('cancel failed'))],
  ])('fails closed when body cancellation %s', async (_label, cancelImpl) => {
    const input = refreshInput();
    const state = installDatabase([loadedRow(input)]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({
      status: 'available',
      token: String(input.credential.refresh_token_encrypted),
    });
    const cancel = vi.fn(cancelImpl);
    const response = {
      headers: new Headers({ 'Content-Length': 'not-a-length' }),
      body: { cancel },
    } as unknown as Response;

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-fixture-value-for-request-signing',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'synthetic-value' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => response) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
    expect(state.leases.size).toBe(0);
  });

  it('keeps the credential usable when a refresh arrives while another attempt holds the lease', async () => {
    const input = refreshInput();
    const row = loadedRow(input);
    const state = installDatabase([row]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    const stalled = Promise.withResolvers<Response>();
    let providerCalls = 0;
    const fetchMock = vi.fn(() => {
      providerCalls += 1;
      return stalled.promise;
    });
    const refresher = new GitLabOAuthCredentialRefresher(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
        GITLAB_CLIENT_ID: 'client-id',
        STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
      },
      {
        crypto,
        now: () => new Date('2026-07-13T12:00:00.000Z'),
        fetch: fetchMock as unknown as typeof fetch,
      }
    );

    const winner = refresher.refresh(input);
    await vi.waitFor(() => expect(providerCalls).toBe(1));

    await expect(refresher.refresh(input)).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(providerCalls).toBe(1);
    expect(state.credentialUpdates).toEqual([]);

    stalled.resolve(refreshedTokenResponse());
    await expect(winner).resolves.toEqual({
      status: 'available',
      token: 'new-access-token',
      credentialVersion: 2,
    });
    expect(state.credentialUpdates).toEqual([expect.objectContaining({ credential_version: 2 })]);
    expect(state.leases.size).toBe(0);
  });

  it('does not revoke when another attempt took over the exchange lease', async () => {
    const input = refreshInput();
    const row = loadedRow(input);
    const state = installDatabase([row]);
    state.releaseDenied = true;
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(
            async () =>
              new Response(JSON.stringify({ error: 'invalid_grant' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              })
          ) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(state.credentialUpdates).toEqual([]);
  });

  it.each([403, 503])(
    'never claims the lease or spends the refresh token when the Cloud KMS pre-wrap fails with %s',
    async status => {
      const input = refreshInput();
      const state = installDatabase([loadedRow(input)]);
      const kms = fakeKmsBinding();
      kms.failWith(status);
      const crypto = new GitLabCredentialCrypto({ KMS_GCP: kms.binding });
      vi.spyOn(crypto, 'decrypt').mockResolvedValue({
        status: 'available',
        token: 'refresh-token',
      });
      const providerFetch = vi.fn(async () => refreshedTokenResponse());

      await expect(
        new GitLabOAuthCredentialRefresher(
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
            GITLAB_CLIENT_ID: 'client-id',
            STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
          },
          {
            crypto,
            now: () => new Date('2026-07-13T12:00:00.000Z'),
            fetch: providerFetch as unknown as typeof fetch,
          }
        ).refresh(input)
      ).resolves.toEqual({ status: 'temporarily_unavailable' });
      expect(providerFetch).not.toHaveBeenCalled();
      // The pre-wrap runs before the lease, so a failure never claims one.
      expect(state.leaseClaims).toBe(0);
      expect(state.leases.size).toBe(0);
      expect(state.credentialUpdates).toEqual([]);
      expect(state.integrationUpdates).toEqual([]);
    }
  );

  it('seals the next generation locally under scm-oauth and wipes the unused DEKs', async () => {
    const input = refreshInput();
    const state = installDatabase([loadedRow(input)]);
    const kms = fakeKmsBinding();
    const crypto = new GitLabCredentialCrypto({ KMS_GCP: kms.binding });
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    let kmsCallsAtExchange = -1;
    const providerFetch = vi.fn(async () => {
      kmsCallsAtExchange = kms.calls.length;
      return refreshedTokenResponse();
    });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: providerFetch as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'new-access-token', credentialVersion: 2 });
    // Both wraps finished before the exchange; the commit made no Cloud KMS call.
    expect(kmsCallsAtExchange).toBe(2);
    expect(kms.calls).toHaveLength(2);
    const [update] = state.credentialUpdates;
    expect(JSON.parse(String(update?.access_token_encrypted))).toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
    });
    expect(JSON.parse(String(update?.refresh_token_encrypted))).toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
    });
  });

  it('unwraps a KMS refresh token before the lease and makes no KMS call inside a transaction', async () => {
    const kms = fakeKmsBinding();
    const base = refreshInput();
    const refreshAad = buildGitLabOAuthCredentialAad({
      credentialId: base.credential.id,
      integrationId: base.credential.platform_integration_id,
      providerBaseUrl: base.credential.provider_base_url,
      owner: base.owner,
      authorizedByUserId: base.credential.authorized_by_user_id,
      credentialVersion: base.credential.credential_version,
      kind: 'refresh',
    });
    const input = {
      ...base,
      credential: {
        ...base.credential,
        refresh_token_encrypted: await kms.seal('kms-refresh-token', refreshAad),
      },
    };
    const state = installDatabase([loadedRow(input)]);
    let kmsCallsInTransaction = 0;
    const binding = {
      fetch: (request: RequestInfo | URL, init?: RequestInit) => {
        if (state.depth > 0) kmsCallsInTransaction += 1;
        return kms.binding.fetch(request, init);
      },
    };
    const crypto = new GitLabCredentialCrypto({ KMS_GCP: binding });
    let exchangedRefreshToken: unknown;
    let kmsCallsAtExchange = -1;
    const providerFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      kmsCallsAtExchange = kms.calls.length;
      // The test's own request body, built by `requestOAuthRefresh`.
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        refresh_token: string;
      };
      exchangedRefreshToken = body.refresh_token;
      return refreshedTokenResponse();
    });
    const callsBeforeRefresh = kms.calls.length;

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: providerFetch as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'new-access-token', credentialVersion: 2 });
    expect(exchangedRefreshToken).toBe('kms-refresh-token');
    // Two wraps and one unwrap, all before the lease; none during or after the exchange.
    expect(kmsCallsAtExchange - callsBeforeRefresh).toBe(3);
    expect(kms.calls.length).toBe(kmsCallsAtExchange);
    expect(kmsCallsInTransaction).toBe(0);
  });

  it('enforces live organization, membership, and integration guards in load and commit SQL', () => {
    const db = getWorkerDb('postgres://query-builder');
    const orgInput = orgRefreshInput();
    const personalInput = refreshInput();

    const orgLoadQuery = buildGitLabOAuthRefreshRowQuery(db, orgInput).toSQL();
    expect(orgLoadQuery.sql).toContain('left join "organizations"');
    expect(orgLoadQuery.sql).toContain('left join "organization_memberships"');
    expect(orgLoadQuery.sql).toContain('inner join "kilocode_users"');
    expect(orgLoadQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(orgLoadQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(orgLoadQuery.sql).toContain('"organizations"."id" is not null');
    expect(orgLoadQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(orgLoadQuery.sql).toContain('"organization_memberships"."id" is not null');
    expect(orgLoadQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(orgLoadQuery.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(orgLoadQuery.params).toContain(orgInput.owner.id);
    expect(orgLoadQuery.params).toContain(orgInput.actor.userId);

    const orgCommitUpdate = db
      .update(platform_oauth_credentials)
      .set({ credential_version: 2 })
      .where(buildLiveGitLabOAuthParentCondition(db, orgInput))
      .toSQL();
    expect(orgCommitUpdate.sql).toContain('exists (select');
    expect(orgCommitUpdate.sql).toContain('inner join "kilocode_users"');
    expect(orgCommitUpdate.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(orgCommitUpdate.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(orgCommitUpdate.sql).toContain('inner join "organizations"');
    expect(orgCommitUpdate.sql).toContain('inner join "organization_memberships"');
    expect(orgCommitUpdate.sql).toContain('"organizations"."deleted_at" is null');
    expect(orgCommitUpdate.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(orgCommitUpdate.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(orgCommitUpdate.params).toContain(orgInput.owner.id);
    expect(orgCommitUpdate.params).toContain(orgInput.actor.userId);

    const personalLoadQuery = buildGitLabOAuthRefreshRowQuery(db, personalInput).toSQL();
    expect(personalLoadQuery.sql).toContain(
      '"platform_integrations"."owned_by_organization_id" is null'
    );
    expect(personalLoadQuery.sql).toContain('inner join "kilocode_users"');
    expect(personalLoadQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(personalLoadQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(personalLoadQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(personalLoadQuery.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(personalLoadQuery.sql).not.toContain('"organizations"."id" is not null');
    expect(personalLoadQuery.sql).not.toContain('"organization_memberships"."id" is not null');

    const personalCommitUpdate = db
      .update(platform_oauth_credentials)
      .set({ credential_version: 2 })
      .where(buildLiveGitLabOAuthParentCondition(db, personalInput))
      .toSQL();
    expect(personalCommitUpdate.sql).toContain(
      '"platform_integrations"."owned_by_organization_id" is null'
    );
    expect(personalCommitUpdate.sql).toContain('inner join "kilocode_users"');
    expect(personalCommitUpdate.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(personalCommitUpdate.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(personalCommitUpdate.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(personalCommitUpdate.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(personalCommitUpdate.sql).not.toContain('"organizations"');
    expect(personalCommitUpdate.sql).not.toContain('"organization_memberships"');
  });

  it('refreshes an organization credential when the organization, membership, and integration are live', async () => {
    const input = orgRefreshInput();
    const state = installDatabase([loadedRow(input)]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => refreshedTokenResponse()) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'new-access-token', credentialVersion: 2 });
    expect(state.credentialUpdates).toHaveLength(1);
    expect(state.integrationUpdates).toHaveLength(1);
  });

  it('treats an empty blocked_reason with no blocked_at as an unblocked actor', async () => {
    const input = orgRefreshInput();
    const state = installDatabase([loadedRow(input, { userBlockedReason: '' })]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => refreshedTokenResponse()) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'available', token: 'new-access-token', credentialVersion: 2 });
    expect(state.credentialUpdates).toHaveLength(1);
    expect(state.integrationUpdates).toHaveLength(1);
  });

  it.each([
    ['deleted organization', { organizationDeletedAt: '2026-07-13T11:00:00.000Z' }],
    ['missing organization', { organizationId: null }],
    ['removed member', { membershipId: null }],
    ['suspended integration', { suspendedAt: '2026-07-13T11:00:00.000Z' }],
    ['auth-invalid integration', { authInvalidAt: '2026-07-13T11:00:00.000Z' }],
    ['blocked user (blocked_at)', { userBlockedAt: '2026-07-13T11:00:00.000Z' }],
    ['blocked user (blocked_reason)', { userBlockedReason: 'abuse' }],
  ])('rejects %s on load without claiming a lease or calling GitLab', async (_label, overrides) => {
    const input = orgRefreshInput();
    const state = installDatabase([loadedRow(input, overrides)]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    const fetchMock = vi.fn(async () => refreshedTokenResponse());

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.leaseClaims).toBe(0);
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
  });

  it.each([
    ['deleted organization', { organizationDeletedAt: '2026-07-13T11:00:00.000Z' }],
    ['removed member', { membershipId: null }],
    ['suspended integration', { suspendedAt: '2026-07-13T11:00:00.000Z' }],
    ['auth-invalid integration', { authInvalidAt: '2026-07-13T11:00:00.000Z' }],
    ['blocked user (blocked_at)', { userBlockedAt: '2026-07-13T11:00:00.000Z' }],
    ['blocked user (blocked_reason)', { userBlockedReason: 'abuse' }],
  ])('rejects %s on commit without persisting refreshed tokens', async (_label, overrides) => {
    const input = orgRefreshInput();
    const live = loadedRow(input);
    const revoked = loadedRow(input, overrides);
    // Precheck load, load 1 (before lease), load 2 (after lease), load 3 (inside commitRefresh).
    const state = installDatabase([live, live, live, revoked]);
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });
    const fetchMock = vi.fn(async () => refreshedTokenResponse());

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: fetchMock as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.credentialUpdates).toEqual([]);
    expect(state.integrationUpdates).toEqual([]);
    expect(state.leases.size).toBe(0);
  });

  it('rolls back and returns reconnect_required when the guarded integration update matches 0 rows', async () => {
    const input = orgRefreshInput();
    const live = loadedRow(input);
    let rolledBack = false;
    const select = chainableSelectMock(async () => [live]);
    const tx = {
      execute: vi.fn(async () => undefined),
      select,
      ...grantedLeaseStubs(),
      update: vi.fn((table: unknown) => ({
        set: vi.fn(() => ({
          where: vi.fn(() => {
            if (table === platform_oauth_credentials) {
              return { returning: vi.fn(async () => [{ id: input.credential.id }]) };
            }
            if (table === platform_integrations) {
              return { returning: vi.fn(async () => []) };
            }
            throw new Error('Unexpected table');
          }),
        })),
      })),
    };
    getWorkerDbMock.mockReturnValue({
      select,
      transaction: vi.fn(async (callback: (dbTx: typeof tx) => Promise<unknown>) => {
        try {
          return await callback(tx);
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      }),
    });
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({ status: 'available', token: 'refresh-token' });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn(async () => refreshedTokenResponse()) as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(rolledBack).toBe(true);
  });

  it('selects the live-lease precheck in one query while transactional reloads stay lease-free', () => {
    const db = getWorkerDb('postgres://query-builder');
    const input = refreshInput();
    const precheckQuery = buildGitLabOAuthRefreshPrecheckQuery(db, input);
    type PrecheckRow = NonNullable<Awaited<typeof precheckQuery>[number]>;
    expectTypeOf<PrecheckRow['hasLiveLease']>().toEqualTypeOf<boolean>();
    const precheck = precheckQuery.toSQL();
    expect(precheck.sql).toContain('from "oauth_refresh_exchange_leases"');
    expect(precheck.sql).toContain(
      '"oauth_refresh_exchange_leases"."platform_oauth_credential_id"'
    );
    expect(precheck.sql).toContain(
      '"oauth_refresh_exchange_leases"."expires_at" > clock_timestamp()'
    );
    expect(precheck.sql.match(/clock_timestamp\(\)/g)).toHaveLength(1);
    expect(precheck.sql).not.toContain('now()');
    expect(precheck.sql.match(/select 1 from "oauth_refresh_exchange_leases"/g)).toHaveLength(1);
    expect(precheck.params).toContain(input.credential.id);

    const reload = buildGitLabOAuthRefreshRowQuery(db, input).toSQL();
    expect(reload.sql).not.toContain('oauth_refresh_exchange_leases');
    expect(reload.sql).not.toContain('clock_timestamp()');
  });

  it.each<[string, Partial<ReturnType<typeof refreshInput>['credential']>, number]>([
    ['fresh', { access_token_expires_at: '2026-07-13T13:00:00.000Z' }, 1],
    [
      'fresh just after the refresh buffer',
      { access_token_expires_at: '2026-07-13T12:05:00.001Z' },
      1,
    ],
    [
      'already refreshed',
      { credential_version: 2, access_token_expires_at: '2020-01-01T00:00:00.000Z' },
      2,
    ],
  ])(
    'returns a %s credential from the precheck without KMS preparation or a transaction',
    async (_label, credential, expectedVersion) => {
      const input = refreshInput();
      const state = installDatabase([loadedRow(input, { credential })]);
      const crypto = new GitLabCredentialCrypto({});
      const { prepareSeals } = stubSeals(crypto);
      const decrypt = vi
        .spyOn(crypto, 'decrypt')
        .mockResolvedValue({ status: 'available', token: 'current-token' });
      const fetchMock = vi.fn();

      await expect(
        new GitLabOAuthCredentialRefresher(
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
            GITLAB_CLIENT_ID: 'client-id',
            STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
          },
          {
            crypto,
            now: () => new Date('2026-07-13T12:00:00.000Z'),
            fetch: fetchMock as unknown as typeof fetch,
          }
        ).refresh(input)
      ).resolves.toEqual({
        status: 'available',
        token: 'current-token',
        credentialVersion: expectedVersion,
      });

      expect(prepareSeals).not.toHaveBeenCalled();
      expect(decrypt).toHaveBeenCalledTimes(1);
      expect(decrypt.mock.calls[0]?.[0].aad).toContain('"kind":"access"');
      expect(state.transactions).toBe(0);
      expect(state.leaseClaims).toBe(0);
      expect(state.depth).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('treats an expiry exactly at the refresh buffer boundary as due', async () => {
    const input = refreshInput();
    const row = loadedRow(input, {
      credential: { access_token_expires_at: '2026-07-13T12:05:00.000Z' },
    });
    const select = chainableSelectMock(async () => [row]);
    const transaction = vi.fn(async () => {
      throw new Error('stop after boundary precheck');
    });
    getWorkerDbMock.mockReturnValue({ select, transaction });
    const crypto = new GitLabCredentialCrypto({});
    stubSeals(crypto);
    vi.spyOn(crypto, 'decrypt').mockResolvedValue({
      status: 'available',
      token: 'refresh-token',
    });

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn() as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (input: ReturnType<typeof refreshInput>) => PrecheckBailoutCase]>([
    ['a missing row', () => ({ rows: [], expected: 'reconnect_required' })],
    [
      'an invalidated row',
      input => ({
        rows: [loadedRow(input, { credential: { revoked_at: '2026-07-13T11:00:00.000Z' } })],
        expected: 'reconnect_required',
      }),
    ],
    [
      'a suspended integration',
      input => ({
        rows: [loadedRow(input, { suspendedAt: '2026-07-13T11:00:00.000Z' })],
        expected: 'reconnect_required',
      }),
    ],
    [
      'a live exchange lease',
      input => ({ rows: [loadedRow(input)], liveLease: true, expected: 'temporarily_unavailable' }),
    ],
    [
      'a concurrent refresh ciphertext change',
      input => ({
        rows: [loadedRow(input, { credential: { refresh_token_encrypted: 'changed-refresh' } })],
        expected: 'temporarily_unavailable',
      }),
    ],
    [
      'a concurrent client secret ciphertext change',
      input => ({
        rows: [
          loadedRow(input, { credential: { oauth_client_secret_encrypted: 'changed-secret' } }),
        ],
        expected: 'temporarily_unavailable',
      }),
    ],
    [
      'a custom client missing its encrypted secret',
      input => ({
        rows: [loadedRow(input, { metadata: { client_id: 'custom-client-id' } })],
        expected: 'reconnect_required',
      }),
    ],
  ])(
    'skips all KMS work, transactions, and lease claims when the precheck finds %s',
    async (_label, setup) => {
      const input = refreshInput();
      const { rows, liveLease, expected } = setup(input);
      const state = installDatabase(rows);
      if (liveLease) state.leases.set(input.credential.id, 'other-attempt');
      const crypto = new GitLabCredentialCrypto({});
      const { prepareSeals } = stubSeals(crypto);
      const decrypt = vi.spyOn(crypto, 'decrypt');
      const fetchMock = vi.fn();

      await expect(
        new GitLabOAuthCredentialRefresher(
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
            GITLAB_CLIENT_ID: 'client-id',
            STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
          },
          {
            crypto,
            now: () => new Date('2026-07-13T12:00:00.000Z'),
            fetch: fetchMock as unknown as typeof fetch,
          }
        ).refresh(input)
      ).resolves.toEqual({ status: expected });

      expect(prepareSeals).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(state.transactions).toBe(0);
      expect(state.leaseClaims).toBe(0);
      expect(state.depth).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('maps a precheck query failure to temporary unavailability without invoking KMS', async () => {
    const input = refreshInput();
    const select = chainableSelectMock(async () => {
      throw new Error('database unavailable');
    });
    const transaction = vi.fn();
    getWorkerDbMock.mockReturnValue({ select, transaction });
    const crypto = new GitLabCredentialCrypto({});
    const { prepareSeals } = stubSeals(crypto);
    const decrypt = vi.spyOn(crypto, 'decrypt');

    await expect(
      new GitLabOAuthCredentialRefresher(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' } as Hyperdrive,
          GITLAB_CLIENT_ID: 'client-id',
          STS: testSts({ GITLAB_CLIENT_SECRET: 'client-secret' }),
        },
        {
          crypto,
          now: () => new Date('2026-07-13T12:00:00.000Z'),
          fetch: vi.fn() as unknown as typeof fetch,
        }
      ).refresh(input)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    expect(prepareSeals).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});
