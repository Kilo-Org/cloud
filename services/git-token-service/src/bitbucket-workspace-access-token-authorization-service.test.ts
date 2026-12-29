import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { getWorkerDb } from '@kilocode/db/client';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
  buildBitbucketWorkspaceAccessTokenAad,
  type BitbucketWorkspaceAccessTokenInvalidationReason,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  fakeKmsBinding,
  forbiddenSts,
  relabelKmsEnvelopeKey,
  tamperKmsEnvelope,
  type FakeKmsFailure,
} from './kms-test-fixture';
import { clearGitTokenKmsDekCache } from './kms-envelope.js';
import {
  BitbucketWorkspaceAccessTokenAuthorizationService,
  buildBitbucketWorkspaceAccessTokenAuthorizationQuery,
  buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery,
  buildBitbucketWorkspaceAccessTokenInvalidationQuery,
  buildBitbucketWorkspaceAccessTokenMarkUsedQuery,
  toBitbucketWorkspaceAccessTokenAuthorizationCandidate,
  withBitbucketWorkspaceAccessTokenOrganizationLock,
  type BitbucketWorkspaceAccessTokenAuthorizationCandidate,
  type BitbucketWorkspaceAccessTokenAuthorizationFence,
  type BitbucketWorkspaceAccessTokenAuthorizationStore,
} from './bitbucket-workspace-access-token-authorization-service.js';
import { LAST_USED_AT_FRESHNESS_MS, lastUsedAtStaleBefore } from './lib/last-used-at.js';

const organizationId = '123e4567-e89b-12d3-a456-426614174030';
const integrationId = '123e4567-e89b-12d3-a456-426614174031';
const credentialId = '123e4567-e89b-12d3-a456-426614174032';
const workspaceUuid = '123e4567-e89b-12d3-a456-426614174033';
const now = new Date('2026-06-24T10:00:00.000Z');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const mismatchedPublicKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .publicKey.export({ type: 'spki', format: 'pem' })
  .toString();

function fence(
  candidate: BitbucketWorkspaceAccessTokenAuthorizationCandidate,
  userId = candidate.workflowGrantSubjectId ?? 'member-1'
) {
  return {
    userId,
    organizationId: candidate.organizationId,
    integrationId: candidate.integrationId,
    credentialId: candidate.credentialId,
    credentialVersion: candidate.credentialVersion,
  };
}

function candidate(
  overrides: Partial<BitbucketWorkspaceAccessTokenAuthorizationCandidate> = {}
): BitbucketWorkspaceAccessTokenAuthorizationCandidate {
  const credentialVersion = overrides.credentialVersion ?? 3;
  const tokenEncrypted = encryptKeyedEnvelope(
    'ATCT-runtime-token',
    BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
    { keyId: 'active', publicKeyPem },
    buildBitbucketWorkspaceAccessTokenAad({
      organizationId,
      integrationId,
      credentialId,
      credentialVersion,
    })
  );

  return {
    integrationId,
    credentialId,
    organizationId,
    ownedByUserId: null,
    platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
    integrationType: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
    integrationStatus: 'active',
    installationId: null,
    accountId: workspaceUuid,
    accountLogin: 'acme',
    authInvalidAt: null,
    suspendedAt: null,
    createdByUserId: 'member-1',
    workflowGrantId: null,
    workflowGrantSubjectId: null,
    hasWorkflowGrantMetadata: false,
    isDisconnectFenced: false,
    tokenEncrypted,
    providerCredentialType: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
    providerScopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    providerVerifiedAt: '2026-06-24T09:00:00.000Z',
    lastValidatedAt: '2026-06-24T09:00:00.000Z',
    credentialVersion,
    ...overrides,
  };
}

class StatefulAuthorizationStore implements BitbucketWorkspaceAccessTokenAuthorizationStore {
  loadCount = 0;
  verifyCount = 0;
  used: Array<{ fence: BitbucketWorkspaceAccessTokenAuthorizationFence; at: string }> = [];
  staleBeforeCalls: Array<string | undefined> = [];
  invalidations: Array<{
    fence: BitbucketWorkspaceAccessTokenAuthorizationFence;
    reason: BitbucketWorkspaceAccessTokenInvalidationReason;
    at: string;
  }> = [];

  constructor(public current: BitbucketWorkspaceAccessTokenAuthorizationCandidate | null) {}

  async findAuthorization(): Promise<BitbucketWorkspaceAccessTokenAuthorizationCandidate | null> {
    this.loadCount += 1;
    return this.current;
  }

  async verifyFence(
    authorizationFence: BitbucketWorkspaceAccessTokenAuthorizationFence
  ): Promise<boolean> {
    this.verifyCount += 1;
    return (
      this.current !== null &&
      JSON.stringify(fence(this.current)) === JSON.stringify(authorizationFence)
    );
  }

  async markUsed(
    authorizationFence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    at: string,
    _requireCurrent?: boolean,
    staleBefore?: string
  ): Promise<boolean> {
    this.staleBeforeCalls.push(staleBefore);
    if (
      !this.current ||
      JSON.stringify(fence(this.current)) !== JSON.stringify(authorizationFence)
    ) {
      return false;
    }
    this.used.push({ fence: authorizationFence, at });
    return true;
  }

  async invalidate(
    authorizationFence: BitbucketWorkspaceAccessTokenAuthorizationFence,
    reason: BitbucketWorkspaceAccessTokenInvalidationReason,
    at: string
  ): Promise<boolean> {
    if (
      !this.current ||
      JSON.stringify(fence(this.current)) !== JSON.stringify(authorizationFence)
    ) {
      return false;
    }
    this.invalidations.push({ fence: authorizationFence, reason, at });
    return true;
  }
}

type TestAuthorizationEnv = ConstructorParameters<
  typeof BitbucketWorkspaceAccessTokenAuthorizationService
>[0] &
  Partial<Pick<CloudflareEnv, 'STS' | 'STS_BROKER_CALLER_HMAC_KEY'>>;

function service(
  store: StatefulAuthorizationStore,
  envOverrides: Partial<TestAuthorizationEnv> = {}
) {
  const env: TestAuthorizationEnv = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    HYPERDRIVE: {
      connectionString: 'postgres://unused',
      host: 'unused',
      ip: '240.0.0.1',
      port: 5432,
      user: 'unused',
      password: 'unused',
      database: 'unused',
      connect: () => {
        throw new Error('unused in this test');
      },
    },
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKeyPem).toString('base64'),
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKeyPem).toString('base64'),
    ...envOverrides,
  };
  return new BitbucketWorkspaceAccessTokenAuthorizationService(env, { store, now: () => now });
}

describe('BitbucketWorkspaceAccessTokenAuthorizationService', () => {
  it('queries an exact organization credential for a current member', () => {
    const query = buildBitbucketWorkspaceAccessTokenAuthorizationQuery(
      getWorkerDb('postgres://query-builder'),
      { userId: 'member-1', organizationId }
    ).toSQL();

    expect(query.sql).toContain('inner join "platform_access_token_credentials"');
    expect(query.sql).toContain(
      '"platform_access_token_credentials"."platform_integration_id" = "platform_integrations"."id"'
    );
    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_access_token_credentials"."expires_at"');
    expect(query.sql).toContain('inner join "kilocode_users"');
    expect(query.sql).toContain('exists (select');
    expect(query.sql).toContain('"organization_memberships"');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).not.toContain('"kilocode_users"."is_admin"');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.params).toContain('member-1');
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM);
    expect(query.params).toContain(BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE);
  });

  it('does not admit an administrator without an organization membership', () => {
    const query = buildBitbucketWorkspaceAccessTokenAuthorizationQuery(
      getWorkerDb('postgres://query-builder'),
      { userId: 'administrator-1', organizationId }
    ).toSQL();

    expect(query.sql.match(/exists \(select/g)).toHaveLength(1);
    expect(query.sql).not.toContain('"kilocode_users"."is_admin"');
    expect(query.params).toContain('administrator-1');
    expect(query.params).toContain(organizationId);
  });

  it('uses exact credential generation fences', () => {
    const db = getWorkerDb('postgres://query-builder');
    const authorizationFence = fence(candidate());

    const generationQuery = buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery(
      db,
      authorizationFence
    ).toSQL();
    expect(generationQuery.sql).toContain('from "platform_access_token_credentials"');
    expect(generationQuery.sql).toContain('inner join "platform_integrations"');
    expect(generationQuery.sql).toContain('inner join "organizations"');
    expect(generationQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(generationQuery.sql).toContain('inner join "organization_memberships"');
    expect(generationQuery.sql).toContain('inner join "kilocode_users"');
    expect(generationQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(generationQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(generationQuery.sql).toContain('"platform_integrations"."integration_status" =');
    expect(generationQuery.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(generationQuery.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(generationQuery.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(generationQuery.sql).not.toContain(
      '"platform_access_token_credentials"."owned_by_organization_id"'
    );
    expect(generationQuery.sql).not.toContain('"platform_access_token_credentials"."platform"');
    expect(generationQuery.sql).not.toContain(
      '"platform_access_token_credentials"."integration_type"'
    );
    expect(generationQuery.sql).toContain('"platform_integration_id" =');
    expect(generationQuery.sql).toContain('"credential_version" =');
    expect(generationQuery.params).toEqual(
      expect.arrayContaining(['member-1', organizationId, integrationId, credentialId, 3])
    );

    const invalidationQuery = buildBitbucketWorkspaceAccessTokenInvalidationQuery(
      db,
      authorizationFence,
      'provider_rejected',
      now.toISOString()
    ).toSQL();
    expect(invalidationQuery.sql).not.toContain('exists (select');
    expect(invalidationQuery.sql).toContain('update "platform_integrations"');
    expect(invalidationQuery.sql).toContain('"owned_by_organization_id" =');
    expect(invalidationQuery.params).toEqual(
      expect.arrayContaining([organizationId, integrationId, 'provider_rejected'])
    );
  });

  it('acquires the organization transaction lock before the fresh generation recheck', async () => {
    const events: string[] = [];
    const database = {
      transaction: async (
        operation: (tx: { execute: () => Promise<void> }) => Promise<boolean>
      ) => {
        events.push('transaction');
        return operation({
          execute: async () => {
            events.push('lock');
          },
        });
      },
    };

    await expect(
      withBitbucketWorkspaceAccessTokenOrganizationLock(
        database as never,
        organizationId,
        async () => {
          events.push('fresh-generation-recheck');
          return true;
        }
      )
    ).resolves.toBe(true);
    expect(events).toEqual(['transaction', 'lock', 'fresh-generation-recheck']);
  });

  it('makes exact-generation last-used writes monotonic', () => {
    const query = buildBitbucketWorkspaceAccessTokenMarkUsedQuery(
      getWorkerDb('postgres://query-builder'),
      fence(candidate()),
      now.toISOString()
    ).toSQL();

    expect(query.sql).toContain('update "platform_access_token_credentials"');
    expect(query.sql).not.toContain(
      '"platform_access_token_credentials"."owned_by_organization_id"'
    );
    expect(query.sql).toContain('exists (select');
    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('inner join "organization_memberships"');
    expect(query.sql).toContain('inner join "kilocode_users"');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"platform_integration_id" =');
    expect(query.sql).toContain('"credential_version" =');
    expect(query.sql).toContain('"last_used_at" is null');
    expect(query.sql).toContain('"last_used_at" <');
    expect(query.params).toEqual(
      expect.arrayContaining([
        'member-1',
        organizationId,
        integrationId,
        credentialId,
        3,
        now.toISOString(),
      ])
    );
  });

  it('makes stale-before last-used writes inclusive and monotonic', () => {
    const db = getWorkerDb('postgres://query-builder');
    const query = buildBitbucketWorkspaceAccessTokenMarkUsedQuery(
      db,
      fence(candidate()),
      now.toISOString(),
      '2026-06-24T09:55:00.000Z'
    ).toSQL();

    expect(query.sql).toContain('"last_used_at" is null');
    expect(query.sql).toContain('"last_used_at" <=');
    expect(query.params).toEqual(
      expect.arrayContaining(['2026-06-24T09:55:00.000Z', now.toISOString()])
    );
  });

  it('skips markUsed and verifies the fence for a fresh lastUsedAt', async () => {
    const stored = candidate({ lastUsedAt: '2026-06-24T09:58:00.000Z' });
    const store = new StatefulAuthorizationStore(stored);

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toMatchObject({ status: 'available', token: 'ATCT-runtime-token' });
    expect(store.used).toEqual([]);
    expect(store.verifyCount).toBe(1);
  });

  it('fails closed when the fresh-path fence check returns false', async () => {
    const stored = candidate({ lastUsedAt: '2026-06-24T09:58:00.000Z' });
    const store = new StatefulAuthorizationStore(stored);
    store.verifyFence = async () => {
      store.verifyCount += 1;
      return false;
    };

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(store.used).toEqual([]);
    expect(store.verifyCount).toBe(1);
  });

  it('returns temporarily_unavailable when the fresh-path fence check throws', async () => {
    const stored = candidate({ lastUsedAt: '2026-06-24T09:58:00.000Z' });
    const store = new StatefulAuthorizationStore(stored);
    store.verifyFence = async () => {
      throw new Error('database unavailable');
    };

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(store.used).toEqual([]);
  });

  it('treats a future lastUsedAt as fresh without rewinding it', async () => {
    const stored = candidate({ lastUsedAt: '2026-06-24T10:05:00.000Z' });
    const store = new StatefulAuthorizationStore(stored);

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toMatchObject({ status: 'available' });
    expect(store.used).toEqual([]);
    expect(store.verifyCount).toBe(1);
  });

  it.each([
    ['null', null],
    ['exact boundary', new Date(now.getTime() - LAST_USED_AT_FRESHNESS_MS).toISOString()],
    ['stale', '2026-06-24T09:40:00.000Z'],
    ['unparseable', 'not-a-timestamp'],
  ])('marks %s lastUsedAt used with requireCurrent and staleBefore', async (_case, lastUsedAt) => {
    const stored = candidate({ lastUsedAt });
    const store = new StatefulAuthorizationStore(stored);
    let requireCurrent: boolean | undefined;
    const markUsed = store.markUsed.bind(store);
    store.markUsed = async (authorizationFence, at, requireCurrentArg, staleBefore) => {
      requireCurrent = requireCurrentArg;
      return markUsed(authorizationFence, at, requireCurrentArg, staleBefore);
    };

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toMatchObject({ status: 'available' });
    expect(requireCurrent).toBe(true);
    expect(store.used).toHaveLength(1);
    expect(store.verifyCount).toBe(0);
    expect(store.staleBeforeCalls).toEqual([lastUsedAtStaleBefore(now.getTime())]);
  });

  it('debounces repeated releases within the freshness window to one write', async () => {
    const store = new StatefulAuthorizationStore(candidate({ lastUsedAt: null }));
    const markUsed = store.markUsed.bind(store);
    store.markUsed = async (authorizationFence, at, requireCurrent, staleBefore) => {
      const result = await markUsed(authorizationFence, at, requireCurrent, staleBefore);
      if (result && store.current) {
        store.current = { ...store.current, lastUsedAt: at };
      }
      return result;
    };
    const authorizationService = service(store);

    for (let index = 0; index < 10; index += 1) {
      await expect(
        authorizationService.getAuthorization({ userId: 'member-1', orgId: organizationId })
      ).resolves.toMatchObject({ status: 'available' });
    }
    expect(store.used).toHaveLength(1);
    expect(store.verifyCount).toBe(9);
  });

  it('refuses soft-deleted organizations across authorization, generation fence, and markUsed', async () => {
    const db = getWorkerDb('postgres://query-builder');
    const authorizationFence = fence(candidate());

    for (const query of [
      buildBitbucketWorkspaceAccessTokenAuthorizationQuery(db, {
        userId: 'member-1',
        organizationId,
      }).toSQL(),
      buildBitbucketWorkspaceAccessTokenCredentialGenerationQuery(db, authorizationFence).toSQL(),
      buildBitbucketWorkspaceAccessTokenMarkUsedQuery(
        db,
        authorizationFence,
        now.toISOString()
      ).toSQL(),
    ]) {
      expect(query.sql).toContain('inner join "organizations"');
      expect(query.sql).toContain('"organizations"."deleted_at" is null');
    }

    const store = new StatefulAuthorizationStore(null);
    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'not_connected' });
    expect(store.used).toEqual([]);
  });

  it.each([undefined, '', 'not-an-organization-id'])(
    'requires a valid organization %j before credential lookup',
    async orgId => {
      const store = new StatefulAuthorizationStore(candidate());

      await expect(service(store).getAuthorization({ userId: 'member-1', orgId })).resolves.toEqual(
        {
          status: 'invalid_request',
        }
      );
      expect(store.loadCount).toBe(0);
    }
  );

  it('decrypts a verified organization Workspace Access Token and fences last use', async () => {
    const storedCandidate = candidate();
    const store = new StatefulAuthorizationStore(storedCandidate);

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({
      status: 'available',
      token: 'ATCT-runtime-token',
      userId: 'member-1',
      organizationId,
      integrationId,
      credentialId,
      credentialVersion: 3,
      providerScopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      workspace: { uuid: workspaceUuid, slug: 'acme' },
    });
    expect(store.used).toEqual([{ fence: fence(storedCandidate), at: now.toISOString() }]);
    expect(store.invalidations).toEqual([]);
  });

  it('releases a UTS request only for the grant stored on the row and its connecting member', async () => {
    const grantId = '7d4a0f8e-2c3b-4f6a-9b1d-5e8c7a6b4d21';
    const bound = candidate({ createdByUserId: 'member-1', workflowGrantId: grantId });
    const release = (store: StatefulAuthorizationStore, userId: string, workflowGrantId: string) =>
      service(store).getAuthorization({
        userId,
        orgId: organizationId,
        workflow: { grantId: workflowGrantId, integrationId, workspaceUuid, workspaceSlug: 'acme' },
      });

    await expect(
      release(new StatefulAuthorizationStore(bound), 'member-1', grantId)
    ).resolves.toMatchObject({ status: 'available', integrationId });

    for (const [stored, userId, presented] of [
      [bound, 'member-1', '0b9e6c1a-8f2d-4e7b-a3c5-d1f0e9b8a7c6'],
      [bound, 'member-2', grantId],
      [candidate({ createdByUserId: 'member-1', workflowGrantId: null }), 'member-1', grantId],
      [candidate({ createdByUserId: 'member-1', workflowGrantId: grantId }), 'member-2', grantId],
    ] as const) {
      const store = new StatefulAuthorizationStore(stored);
      await expect(release(store, userId, presented)).resolves.toEqual({
        status: 'reconnect_required',
      });
      expect(store.used).toEqual([]);
    }
  });

  it('refuses the HTTP release fallback for a row that carries grant metadata', async () => {
    for (const stored of [
      candidate({ hasWorkflowGrantMetadata: true, workflowGrantId: randomUUID() }),
      candidate({ hasWorkflowGrantMetadata: true }),
    ]) {
      const store = new StatefulAuthorizationStore(stored);
      await expect(
        service(store).getAuthorization({
          userId: 'member-1',
          orgId: organizationId,
          requireUnenrolled: true,
        })
      ).resolves.toEqual({ status: 'reconnect_required' });
      expect(store.used).toEqual([]);
    }
  });

  it('keeps releasing a grant-bearing workspace for internal callers', async () => {
    const store = new StatefulAuthorizationStore(
      candidate({ hasWorkflowGrantMetadata: true, workflowGrantId: randomUUID() })
    );
    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toMatchObject({ status: 'available', integrationId });
  });

  it.each([
    ['disconnecting or malformed', { hasWorkflowGrantMetadata: true }],
    ['tombstoned', { hasWorkflowGrantMetadata: true, workflowGrantSubjectId: null }],
    ['partial', { hasWorkflowGrantMetadata: true, workflowGrantSubjectId: 'member-2' }],
    [
      'disconnect-fenced without cleanup permission',
      { hasWorkflowGrantMetadata: true, isDisconnectFenced: true },
    ],
  ])(
    'refuses %s grant metadata on non-workflow calls before decrypting or marking used',
    async (_case, overrides) => {
      const store = new StatefulAuthorizationStore(candidate(overrides));

      await expect(
        service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
      ).resolves.toEqual({ status: 'reconnect_required' });
      expect(store.used).toEqual([]);
      expect(store.invalidations).toEqual([]);
      expect(store.verifyCount).toBe(0);
    }
  );

  it('allows only the exact disconnect fence for webhook cleanup', async () => {
    const fenced = candidate({ hasWorkflowGrantMetadata: true, isDisconnectFenced: true });

    await expect(
      service(new StatefulAuthorizationStore(fenced)).getAuthorization({
        userId: 'member-1',
        orgId: organizationId,
        allowDisconnectingWebhookCleanup: true,
      })
    ).resolves.toMatchObject({ status: 'available', integrationId });

    for (const input of [
      {
        userId: 'member-1',
        orgId: organizationId,
        allowDisconnectingWebhookCleanup: true,
        requireUnenrolled: true,
      },
      {
        userId: 'member-1',
        orgId: organizationId,
        allowDisconnectingWebhookCleanup: true,
        workflow: {
          grantId: null,
          integrationId,
          workspaceUuid,
          workspaceSlug: 'acme',
        },
      },
    ]) {
      const store = new StatefulAuthorizationStore(fenced);
      await expect(service(store).getAuthorization(input)).resolves.toEqual({
        status: 'reconnect_required',
      });
      expect(store.used).toEqual([]);
    }

    const tombstoneStore = new StatefulAuthorizationStore(
      candidate({ hasWorkflowGrantMetadata: true })
    );
    await expect(
      service(tombstoneStore).getAuthorization({
        userId: 'member-1',
        orgId: organizationId,
        allowDisconnectingWebhookCleanup: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(tombstoneStore.used).toEqual([]);
  });

  it.each([
    ['exact disconnect fence', { disconnecting: true, workflowGrantSubjectId: null }, true],
    [
      'fence with a grant id',
      { disconnecting: true, workflowGrantId: randomUUID(), workflowGrantSubjectId: null },
      false,
    ],
    ['fence with a subject', { disconnecting: true, workflowGrantSubjectId: 'member-1' }, false],
    ['tombstone without disconnecting', { workflowGrantSubjectId: null }, false],
  ])('derives disconnect-fence metadata state for %s', (_case, metadata, expected) => {
    const parsed = toBitbucketWorkspaceAccessTokenAuthorizationCandidate({
      integrationId,
      organizationId,
      ownedByUserId: null,
      platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
      integrationType: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
      integrationStatus: 'active',
      installationId: null,
      accountId: workspaceUuid,
      accountLogin: 'acme',
      authInvalidAt: null,
      suspendedAt: null,
      createdByUserId: 'member-1',
      metadata,
      credential: {
        id: credentialId,
        platform_integration_id: integrationId,
        owned_by_organization_id: organizationId,
        platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
        integration_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
        token_encrypted: 'ciphertext',
        expires_at: null,
        provider_credential_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
        provider_resource_id: null,
        provider_base_url: null,
        authorized_by_user_id: null,
        provider_metadata: null,
        provider_scopes: ['account'],
        provider_verified_at: '2026-06-24T09:00:00.000Z',
        credential_version: 3,
        last_validated_at: '2026-06-24T09:00:00.000Z',
        last_used_at: null,
        created_at: '2026-06-24T09:00:00.000Z',
        updated_at: '2026-06-24T09:00:00.000Z',
      },
    });
    expect(parsed?.isDisconnectFenced).toBe(expected);
  });

  it('releases a never-enrolled row to the HTTP fallback caller', async () => {
    const store = new StatefulAuthorizationStore(candidate({ hasWorkflowGrantMetadata: false }));
    await expect(
      service(store).getAuthorization({
        userId: 'member-1',
        orgId: organizationId,
        requireUnenrolled: true,
      })
    ).resolves.toMatchObject({ status: 'available', integrationId });
  });

  it('treats missing and failed key resolution as temporary without invalidation', async () => {
    const storedCandidate = candidate();
    const missingKeyStore = new StatefulAuthorizationStore(storedCandidate);
    await expect(
      service(missingKeyStore, {
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: undefined,
      }).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    const missingPublicKeyStore = new StatefulAuthorizationStore(storedCandidate);
    await expect(
      service(missingPublicKeyStore, {
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: undefined,
      }).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    const failedKeyStore = new StatefulAuthorizationStore(storedCandidate);
    await expect(
      service(failedKeyStore, {
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: {
          get: async () => {
            throw new Error('Development key binding unavailable');
          },
        },
      }).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });

    expect(missingKeyStore.invalidations).toEqual([]);
    expect(missingPublicKeyStore.invalidations).toEqual([]);
    expect(failedKeyStore.invalidations).toEqual([]);
  });

  it.each([
    ['mismatched', Buffer.from(mismatchedPublicKeyPem).toString('base64')],
    ['malformed', Buffer.from('not-a-public-key').toString('base64')],
  ])('treats a %s configured RSA public key as temporary without invalidation', async (_, key) => {
    const store = new StatefulAuthorizationStore(candidate());

    await expect(
      service(store, {
        BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: key,
      }).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([]);
  });

  it('treats an unavailable envelope key generation as temporary', async () => {
    const retiredEnvelope = encryptKeyedEnvelope(
      'ATCT-runtime-token',
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
      { keyId: 'retired', publicKeyPem },
      buildBitbucketWorkspaceAccessTokenAad({
        organizationId,
        integrationId,
        credentialId,
        credentialVersion: 3,
      })
    );
    const store = new StatefulAuthorizationStore(candidate({ tokenEncrypted: retiredEnvelope }));

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(store.invalidations).toEqual([]);
  });

  it.each([
    ['malformed envelope', 'not-json'],
    [
      'authenticated decryption failure',
      encryptKeyedEnvelope(
        'ATCT-runtime-token',
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { keyId: 'active', publicKeyPem },
        buildBitbucketWorkspaceAccessTokenAad({
          organizationId,
          integrationId,
          credentialId,
          credentialVersion: 2,
        })
      ),
    ],
  ])('generation-fences encryption_unreadable for %s', async (_case, tokenEncrypted) => {
    const unreadableCandidate = candidate({ tokenEncrypted });
    const store = new StatefulAuthorizationStore(unreadableCandidate);

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([
      {
        fence: fence(unreadableCandidate),
        reason: 'encryption_unreadable',
        at: now.toISOString(),
      },
    ]);
  });

  it.each([
    { providerCredentialType: 'oauth2' },
    { providerScopes: ['account', 'repository'] },
    { providerScopes: ['account', 'repository', 'repository:write'] },
    { providerScopes: ['repository:write', 'account'] },
    { providerVerifiedAt: 'not-a-timestamp' },
    { authInvalidAt: '2026-06-24T09:30:00.000Z' },
    { suspendedAt: '2026-06-24T09:30:00.000Z' },
    { integrationStatus: 'suspended' },
    { ownedByUserId: 'user-1' },
  ])('fails closed for an unverified or inactive candidate %#', async overrides => {
    const store = new StatefulAuthorizationStore(candidate(overrides));

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([]);
  });

  it('fails closed when a fenced last-use update loses rotation or concurrent invalidation', async () => {
    const original = candidate();
    const store = new StatefulAuthorizationStore(original);
    let sawRequireCurrent: boolean | undefined;
    store.markUsed = async (authorizationFence, _at, requireCurrent) => {
      sawRequireCurrent = requireCurrent;
      store.current = candidate({ credentialVersion: original.credentialVersion + 1 });
      return JSON.stringify(authorizationFence) === JSON.stringify(fence(store.current));
    };

    await expect(
      service(store).getAuthorization({ userId: 'member-1', orgId: organizationId })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(sawRequireCurrent).toBe(true);
  });

  it('releases a replaced connection only for the manager whose consent the row records', async () => {
    const grantId = '8b2d4c6e-1f3a-4b5c-9d7e-2a4c6b8d0f13';
    const replaced = candidate({
      createdByUserId: 'member-1',
      workflowGrantId: grantId,
      workflowGrantSubjectId: 'member-2',
    });

    await expect(
      service(new StatefulAuthorizationStore(replaced)).getAuthorization({
        userId: 'member-2',
        orgId: organizationId,
        workflow: { grantId, integrationId, workspaceUuid, workspaceSlug: 'acme' },
      })
    ).resolves.toMatchObject({ status: 'available', integrationId });

    await expect(
      service(new StatefulAuthorizationStore(replaced)).getAuthorization({
        userId: 'member-1',
        orgId: organizationId,
        workflow: { grantId, integrationId, workspaceUuid, workspaceSlug: 'acme' },
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses a workflow release when the credential is replaced before its last-use fence', async () => {
    const grantId = 'c3e1599e-4917-4290-8545-53eb8599f17f';
    const original = candidate({ workflowGrantId: grantId });
    const store = new StatefulAuthorizationStore(original);
    const markUsed = store.markUsed.bind(store);
    store.markUsed = async (authorizationFence, at) => {
      store.current = candidate({ credentialVersion: original.credentialVersion + 1 });
      return markUsed(authorizationFence, at);
    };

    await expect(
      service(store).getAuthorization({
        userId: 'member-1',
        orgId: organizationId,
        workflow: { grantId, integrationId, workspaceUuid, workspaceSlug: 'acme' },
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('does not let a stale generation invalidate a rotated credential', async () => {
    const original = candidate();
    const store = new StatefulAuthorizationStore(original);
    const authorization = await service(store).getAuthorization({
      userId: 'member-1',
      orgId: organizationId,
    });
    if (authorization.status !== 'available') throw new Error('Expected authorization');

    store.current = candidate({ credentialVersion: original.credentialVersion + 1 });
    await service(store).invalidateAuthorization(authorization, 'provider_rejected');

    expect(store.invalidations).toEqual([]);
  });
});

describe('BitbucketWorkspaceAccessTokenAuthorizationService KMS credentials', () => {
  const request = { userId: 'member-1', orgId: organizationId };
  const workspaceAad = (credentialVersion: number) =>
    buildBitbucketWorkspaceAccessTokenAad({
      organizationId,
      integrationId,
      credentialId,
      credentialVersion,
    });

  beforeEach(() => {
    clearGitTokenKmsDekCache();
  });

  it('releases a KMS row without loading the RSA key', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const kmsCandidate = candidate({
      tokenEncrypted: await kms.seal('ATCT-kms-token', workspaceAad(3)),
    });
    const store = new StatefulAuthorizationStore(kmsCandidate);

    await expect(
      service(store, { KMS_GCP: kms.binding, STS: sts }).getAuthorization(request)
    ).resolves.toMatchObject({
      status: 'available',
      token: 'ATCT-kms-token',
      credentialVersion: 3,
    });
    expect(store.used).toEqual([{ fence: fence(kmsCandidate), at: now.toISOString() }]);
    expect(reads).toEqual([]);
  });

  it('reuses an unwrapped KMS DEK across authorization reads and clears it on invalidation', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const kmsCandidate = candidate({
      tokenEncrypted: await kms.seal('ATCT-kms-token', workspaceAad(3)),
    });
    const store = new StatefulAuthorizationStore(kmsCandidate);
    const authorizationService = service(store, { KMS_GCP: kms.binding, STS: sts });
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

    const first = await authorizationService.getAuthorization(request);
    expect(first).toMatchObject({ status: 'available', token: 'ATCT-kms-token' });
    await expect(authorizationService.getAuthorization(request)).resolves.toMatchObject({
      status: 'available',
      token: 'ATCT-kms-token',
    });
    expect(decrypts()).toBe(1);

    if (first.status !== 'available') throw new Error('Expected authorization');
    await authorizationService.invalidateAuthorization(first, 'provider_rejected');
    await expect(authorizationService.getAuthorization(request)).resolves.toMatchObject({
      status: 'available',
      token: 'ATCT-kms-token',
    });
    expect(decrypts()).toBe(2);
    expect(reads).toEqual([]);
  });

  it.each<[string, (seal: (token: string) => Promise<string>) => Promise<string>]>([
    [
      'a malformed stored envelope',
      async () => JSON.stringify({ scheme: 'gcp-kms-aes-256-gcm', version: 1 }),
    ],
    ['a tampered payload', async seal => tamperKmsEnvelope(await seal('ATCT-kms-token'))],
    ['a token outside the Bitbucket family', seal => seal('ghp_not-bitbucket')],
  ])(
    'generation-fences encryption_unreadable for a KMS row with %s, never trying RSA',
    async (_case, storedValue) => {
      const kms = fakeKmsBinding();
      const { sts, reads } = forbiddenSts();
      const unreadableCandidate = candidate({
        tokenEncrypted: await storedValue(token => kms.seal(token, workspaceAad(3))),
      });
      const store = new StatefulAuthorizationStore(unreadableCandidate);

      await expect(
        service(store, { KMS_GCP: kms.binding, STS: sts }).getAuthorization(request)
      ).resolves.toEqual({ status: 'reconnect_required' });
      expect(store.used).toEqual([]);
      expect(store.invalidations).toEqual([
        {
          fence: fence(unreadableCandidate),
          reason: 'encryption_unreadable',
          at: now.toISOString(),
        },
      ]);
      expect(reads).toEqual([]);
    }
  );

  it('asks for a reconnect without invalidating when Cloud KMS rejects the AAD (400)', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const store = new StatefulAuthorizationStore(
      candidate({ tokenEncrypted: await kms.seal('ATCT-kms-token', workspaceAad(2)) })
    );

    await expect(
      service(store, { KMS_GCP: kms.binding, STS: sts }).getAuthorization(request)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([]);
    expect(reads).toEqual([]);
  });

  it.each<[string, FakeKmsFailure | 'unbound' | 'other_key']>([
    ['a missing binding', 'unbound'],
    ['an envelope wrapped by another CryptoKey', 'other_key'],
    ['a refused identity', 403],
    ['a missing CryptoKey (404)', 404],
    ['a redirect (302)', 302],
    ['an outage', 503],
    ['a malformed 200 answer', 'malformed'],
    ['a response CRC32C mismatch', 'bad_crc'],
  ])('never invalidates a KMS row for %s', async (_case, failure) => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const sealed = await kms.seal('ATCT-kms-token', workspaceAad(3));
    const tokenEncrypted = failure === 'other_key' ? relabelKmsEnvelopeKey(sealed) : sealed;
    const store = new StatefulAuthorizationStore(candidate({ tokenEncrypted }));
    if (failure !== 'unbound' && failure !== 'other_key') kms.failWith(failure);

    await expect(
      service(store, {
        ...(failure === 'unbound' ? {} : { KMS_GCP: kms.binding }),
        STS: sts,
      }).getAuthorization(request)
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('refuses a legacy RSA workspace token without invalidating the row or reading STS', async () => {
    const kms = fakeKmsBinding();
    const { sts, reads } = forbiddenSts();
    const store = new StatefulAuthorizationStore(candidate());

    await expect(
      service(store, { KMS_GCP: kms.binding, STS: sts }).getAuthorization(request)
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(store.used).toEqual([]);
    expect(store.invalidations).toEqual([]);
    expect(reads).toEqual([]);
    expect(kms.calls).toEqual([]);
  });
});
