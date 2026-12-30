/* eslint-disable drizzle/enforce-delete-with-where */
import { generateKeyPairSync } from 'node:crypto';
import { decryptKeyedEnvelope } from '@kilocode/encryption';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BitbucketWorkspaceAccessTokenCredentialRowSchema,
  buildBitbucketOrganizationCredentialLockKey,
  buildBitbucketWorkspaceAccessTokenAad,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  bitbucket_grant_retirement_intents,
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as OrganizationAuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import {
  connectBitbucketWorkspaceAccessToken,
  enrollUnenrolledBitbucketWorkspaceAccessTokenGrant,
  disconnectBitbucketWorkspaceAccessToken,
  rotateBitbucketWorkspaceAccessToken,
} from './workspace-access-token-credentials';
import {
  getBitbucketCodeReviewerReadiness,
  getBitbucketWorkspaceAccessTokenStatus,
  readCachedBitbucketWorkspaceAccessTokenRepositories,
} from './workspace-access-token-repository-cache';
import { createWebKmsEncrypter } from '@/lib/gcp/kms-envelope';
import { fakeGcpKms, fakeScmOauthReader } from '@/lib/gcp/kms-test-fake';

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => {
  const actual = jest.requireActual<typeof OrganizationAuditLogsModule>(
    '@kilocode/web-shared/lib/organizations/organization-audit-logs'
  );
  return { ...actual, createAuditLog: jest.fn(actual.createAuditLog) };
});

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
}));

const actualCreateAuditLog = jest.requireActual<typeof OrganizationAuditLogsModule>(
  '@kilocode/web-shared/lib/organizations/organization-audit-logs'
).createAuditLog;
const mockCreateAuditLog = jest.mocked(createAuditLog);

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const mockBitbucketCredentialEncryptionConfig = {
  keyId: 'bitbucket-workspace-token-key-v1',
  publicKey: Buffer.from(testKeyPair.publicKey).toString('base64'),
};

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  get BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID() {
    return mockBitbucketCredentialEncryptionConfig.keyId;
  },
  get BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY() {
    return mockBitbucketCredentialEncryptionConfig.publicKey;
  },
}));

const ACCESS_TOKEN = 'ATCT-connect-workspace-secret';
const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const REPOSITORY_UUID = '22222222-2222-4222-8222-222222222222';

function authenticatedJson(
  body: unknown,
  scopeHeader = 'account repository repository:write pullrequest webhook'
): Response {
  return Response.json(body, {
    headers: {
      'X-Credential-Type': 'workspace_access_token',
      'X-OAuth-Scopes': scopeHeader,
    },
  });
}

function credentialPrivateKeys() {
  return {
    active: {
      keyId: mockBitbucketCredentialEncryptionConfig.keyId,
      privateKeyPem: testKeyPair.privateKey,
    },
  };
}

function mockSuccessfulProviderValidation(
  options: {
    displayName?: string;
    repositoryUuid?: string;
    repositoryName?: string;
    repositorySlug?: string;
    scopeHeader?: string;
    emptyRepositories?: boolean;
    beforeRepositoriesResponse?: () => Promise<void>;
  } = {}
): jest.SpiedFunction<typeof fetch> {
  const repositoryUuid = options.repositoryUuid ?? REPOSITORY_UUID;
  const repositoryName = options.repositoryName ?? 'API';
  const repositorySlug = options.repositorySlug ?? 'api';
  return jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(
      authenticatedJson(
        {
          pagelen: 2,
          values: [{ workspace: { uuid: `{${WORKSPACE_UUID}}`, slug: 'acme' } }],
        },
        options.scopeHeader
      )
    )
    .mockResolvedValueOnce(
      authenticatedJson(
        {
          uuid: `{${WORKSPACE_UUID}}`,
          slug: 'acme',
          name: options.displayName ?? 'Acme Workspace',
        },
        options.scopeHeader
      )
    )
    .mockResolvedValueOnce(authenticatedJson({ pagelen: 1, values: [] }, options.scopeHeader))
    .mockImplementationOnce(async () => {
      await options.beforeRepositoriesResponse?.();
      return authenticatedJson(
        {
          pagelen: 50,
          values: options.emptyRepositories
            ? []
            : [
                {
                  uuid: `{${repositoryUuid}}`,
                  name: repositoryName,
                  slug: repositorySlug,
                  full_name: `acme/${repositorySlug}`,
                  is_private: true,
                  workspace: { uuid: `{${WORKSPACE_UUID}}`, slug: 'acme' },
                  mainbranch: { name: 'main' },
                },
              ],
        },
        options.scopeHeader
      );
    });
}

async function assertCredentialLocksAvailable(organizationId: string, userId: string) {
  await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL lock_timeout = '1000ms'`);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildBitbucketOrganizationCredentialLockKey(organizationId)}, 0))`
    );
    const [actor] = await tx
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('update');
    const [organization] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    const [membership] = await tx
      .select({ id: organization_memberships.id })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, userId)
        )
      )
      .for('update');
    if (!actor || !organization || !membership) throw new Error('Expected authorization rows');
  });
}

describe('Bitbucket Workspace Access Token credentials', () => {
  beforeEach(() => {
    mockCreateAuditLog.mockImplementation(actualCreateAuditLog);
    mockBitbucketCredentialEncryptionConfig.keyId = 'bitbucket-workspace-token-key-v1';
    mockBitbucketCredentialEncryptionConfig.publicKey = Buffer.from(testKeyPair.publicKey).toString(
      'base64'
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(organization_audit_logs);
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(isNotNull(organizations.parent_organization_id));
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  it('refuses a rotation and a new grant bind while disconnect cleanup is running', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Acme Organization', actor.id, 0);
    const fetchSpy = mockSuccessfulProviderValidation();
    const input = {
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    };
    const { integrationId } = await connectBitbucketWorkspaceAccessToken(input);
    fetchSpy.mockClear();
    const createWorkflowGrant = jest.fn();
    await disconnectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId,
      authority: 'member',
      beforeDisconnect: async () => {
        await expect(
          rotateBitbucketWorkspaceAccessToken({ ...input, integrationId, createWorkflowGrant })
        ).rejects.toMatchObject({ code: 'credential_conflict' });
        await expect(
          enrollUnenrolledBitbucketWorkspaceAccessTokenGrant({
            organizationId: organization.id,
            userId: actor.id,
            integrationId,
            grantId: crypto.randomUUID(),
          })
        ).resolves.toBe('skipped');
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(createWorkflowGrant).not.toHaveBeenCalled();
  });

  it('fences a retired grant when disconnect re-verification fails on membership lock contention', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Retired Grant Fence Organization',
      actor.id,
      0
    );
    const grantId = crypto.randomUUID();
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => grantId,
    });
    const holder = await db.$client.connect();
    const retireWorkflowGrant = jest.fn(async () => {
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`,
        [organization.id, actor.id]
      );
    });
    try {
      await holder.query('BEGIN');
      await expect(
        disconnectBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          integrationId: connected.integrationId,
          authority: 'member',
          retireWorkflowGrant,
        })
      ).rejects.toMatchObject({ code: 'credential_conflict' });
      expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
      expect(retireWorkflowGrant).toHaveBeenCalledWith(grantId);
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId));
      expect(row?.metadata).toMatchObject({
        displayName: 'Acme Workspace',
        disconnecting: true,
        workflowGrantSubjectId: null,
      });
      expect(row?.metadata).not.toHaveProperty('workflowGrantId');
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        status: 'reconnect_required',
        recoveryAction: 'disconnect_and_connect',
      });

      await holder.query('ROLLBACK');
      await expect(
        disconnectBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          integrationId: connected.integrationId,
          authority: 'member',
          retireWorkflowGrant,
        })
      ).resolves.toEqual({ integrationId: connected.integrationId });
      expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
      await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
        status: 'not_connected',
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('logs a failed compensation fence and still rethrows the re-verification error', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Fence Failure Organization', actor.id, 0);
    const grantId = crypto.randomUUID();
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => grantId,
    });
    const holder = await db.$client.connect();
    const retireWorkflowGrant = jest.fn(async () => {
      await holder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`,
        [organization.id, actor.id]
      );
    });
    const fenceError = new Error('fence update unavailable');
    const updateSpy = jest.spyOn(db, 'update').mockImplementationOnce(
      () =>
        ({
          set: () => ({
            where: () => ({
              returning: async () => {
                throw fenceError;
              },
            }),
          }),
        }) as never
    );
    const logSpy = jest.mocked(logExceptInTest);
    logSpy.mockClear();
    try {
      await holder.query('BEGIN');
      await expect(
        disconnectBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          integrationId: connected.integrationId,
          authority: 'member',
          retireWorkflowGrant,
        })
      ).rejects.toMatchObject({ code: 'credential_conflict' });
      expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'bitbucket_workspace.disconnect_fence_failed',
          resourceId: connected.integrationId,
          error: fenceError.message,
        })
      );
      const [row] = await db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId));
      expect(row?.metadata).toMatchObject({ workflowGrantId: grantId });
      expect(row?.metadata).not.toHaveProperty('disconnecting');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('mints connect and rotation grants and retires disconnect grants without holding credential locks', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Lock-free Grants Organization', actor.id, 0);
    const connectGrantId = crypto.randomUUID();
    mockSuccessfulProviderValidation();
    let connectMintSawUnlocked = false;
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => {
        await assertCredentialLocksAvailable(organization.id, actor.id);
        connectMintSawUnlocked = true;
        return connectGrantId;
      },
    });
    expect(connectMintSawUnlocked).toBe(true);

    mockSuccessfulProviderValidation();
    const rotateGrantId = crypto.randomUUID();
    let rotateMintSawUnlocked = false;
    const rotated = await rotateBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId: connected.integrationId,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => {
        await assertCredentialLocksAvailable(organization.id, actor.id);
        rotateMintSawUnlocked = true;
        return rotateGrantId;
      },
    });
    expect(rotateMintSawUnlocked).toBe(true);
    expect(rotated.credentialVersion).toBe(2);

    let retireSawUnlocked = false;
    await disconnectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId: connected.integrationId,
      authority: 'member',
      retireWorkflowGrant: async grantId => {
        expect(grantId).toBe(rotateGrantId);
        await assertCredentialLocksAvailable(organization.id, actor.id);
        retireSawUnlocked = true;
      },
    });
    expect(retireSawUnlocked).toBe(true);
  });

  it('atomically connects an organization workspace with encrypted credentials, initialized cache, and audit', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Acme Organization', actor.id, 0);
    mockSuccessfulProviderValidation();

    const result = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, result.integrationId));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, result.integrationId));
    const [audit] = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    if (!integration || !credential || !audit) {
      throw new Error('Expected the complete Bitbucket organization integration');
    }

    expect(result).toEqual({
      integrationId: integration.id,
      workspace: {
        uuid: WORKSPACE_UUID,
        slug: 'acme',
        displayName: 'Acme Workspace',
      },
      credentialVersion: 1,
      repositoryCount: 1,
      validatedAt: expect.any(String),
      unexpectedScopes: [],
    });
    expect(integration).toEqual(
      expect.objectContaining({
        owned_by_organization_id: organization.id,
        owned_by_user_id: null,
        created_by_user_id: actor.id,
        platform: 'bitbucket',
        integration_type: 'workspace_access_token',
        platform_account_id: WORKSPACE_UUID,
        platform_account_login: 'acme',
        platform_installation_id: null,
        permissions: null,
        scopes: null,
        repository_access: 'all',
        repositories: [
          {
            id: REPOSITORY_UUID,
            name: 'API',
            full_name: 'acme/api',
            private: true,
            default_branch: 'main',
          },
        ],
        integration_status: 'active',
        auth_invalid_at: null,
        auth_invalid_reason: null,
        metadata: { displayName: 'Acme Workspace' },
      })
    );
    expect(new Date(integration.repositories_synced_at ?? '').toISOString()).toBe(
      result.validatedAt
    );
    expect(credential).toEqual(
      expect.objectContaining({
        platform_integration_id: integration.id,
        expires_at: null,
        provider_credential_type: 'workspace_access_token',
        provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
        credential_version: 1,
      })
    );
    const credentialProfile = BitbucketWorkspaceAccessTokenCredentialRowSchema.parse(credential);
    expect(new Date(credentialProfile.provider_verified_at).toISOString()).toBe(result.validatedAt);
    expect(new Date(credentialProfile.last_validated_at).toISOString()).toBe(result.validatedAt);

    const aad = buildBitbucketWorkspaceAccessTokenAad({
      credentialId: credential.id,
      integrationId: integration.id,
      organizationId: organization.id,
      credentialVersion: 1,
    });
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        {
          active: {
            keyId: mockBitbucketCredentialEncryptionConfig.keyId,
            privateKeyPem: testKeyPair.privateKey,
          },
        },
        aad
      )
    ).toBe(ACCESS_TOKEN);

    expect(audit).toEqual(
      expect.objectContaining({
        action: 'organization.settings.change',
        actor_id: actor.id,
        actor_email: actor.google_user_email,
        actor_name: actor.google_user_name,
        organization_id: organization.id,
      })
    );
    expect(audit.message).toContain('connected');
    expect(audit.message).toContain(integration.id);
    expect(audit.message).toContain(WORKSPACE_UUID);
    expect(audit.message).toContain('acme');

    const persistedAndReturned = JSON.stringify({ result, integration, credential, audit });
    expect(persistedAndReturned).not.toContain(ACCESS_TOKEN);
    expect(integration.metadata).toEqual({ displayName: 'Acme Workspace' });
  });

  it('connects tokens with additional permissions and reports them for warning', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Broad Scope Organization', actor.id, 0);
    mockSuccessfulProviderValidation({
      scopeHeader:
        'account repository repository:write pullrequest webhook pipeline:write repository:admin',
    });

    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });

    expect(connected.unexpectedScopes).toEqual(['pipeline:write', 'repository:admin']);
    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'connected',
      unexpectedScopes: ['pipeline:write', 'repository:admin'],
    });
  });

  it('connects an empty workspace with an initialized available cache', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Empty Workspace Organization', actor.id, 0);
    mockSuccessfulProviderValidation({ emptyRepositories: true });

    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });

    expect(connected.repositoryCount).toBe(0);
    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'connected',
      repositoryCache: {
        status: 'available',
        repositoryCount: 0,
        syncedAt: expect.any(String),
      },
    });
    await expect(
      readCachedBitbucketWorkspaceAccessTokenRepositories({ organizationId: organization.id })
    ).resolves.toMatchObject({
      status: 'available',
      repositories: [],
      syncedAt: expect.any(String),
    });

    const [integration] = await db
      .select({
        repositories: platform_integrations.repositories,
        syncedAt: platform_integrations.repositories_synced_at,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    expect(integration?.repositories).toEqual([]);
    expect(integration?.syncedAt).not.toBeNull();
  });

  it('uses one canonical organization UUID for connect, rotation, AAD, persistence, and disconnect', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Canonical Organization', actor.id, 0);
    const uppercaseOrganizationId = organization.id.toUpperCase();
    mockSuccessfulProviderValidation();

    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: uppercaseOrganizationId,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const [connectedCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    if (!connectedCredential) throw new Error('Expected connected credential');

    expect(
      decryptKeyedEnvelope(
        connectedCredential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        credentialPrivateKeys(),
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: connectedCredential.id,
          integrationId: connected.integrationId,
          organizationId: organization.id,
          credentialVersion: 1,
        })
      )
    ).toBe(ACCESS_TOKEN);

    const replacementToken = 'ATCT-canonical-rotation-secret';
    mockSuccessfulProviderValidation();
    const rotated = await rotateBitbucketWorkspaceAccessToken({
      organizationId: uppercaseOrganizationId,
      actorUserId: actor.id,
      integrationId: connected.integrationId,
      accessToken: replacementToken,
    });
    const [rotatedCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    if (!rotatedCredential) throw new Error('Expected rotated credential');

    expect(
      decryptKeyedEnvelope(
        rotatedCredential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        credentialPrivateKeys(),
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: rotatedCredential.id,
          integrationId: connected.integrationId,
          organizationId: organization.id,
          credentialVersion: rotated.credentialVersion,
        })
      )
    ).toBe(replacementToken);

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: uppercaseOrganizationId,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        authority: 'member',
      })
    ).resolves.toEqual({ integrationId: connected.integrationId });
    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([]);
  });

  it('reports a rotation as not connected when the integration is deleted during validation', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Deleted Rotation Organization', actor.id, 0);
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const createWorkflowGrant = jest.fn();
    mockSuccessfulProviderValidation({
      beforeRepositoriesResponse: async () => {
        await disconnectBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          integrationId: connected.integrationId,
          authority: 'member',
        });
      },
    });

    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: 'ATCT-deleted-integration-secret',
        createWorkflowGrant,
      })
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(createWorkflowGrant).not.toHaveBeenCalled();
  });

  it('does not let a stale initial connect overwrite a newer Workspace Access Token integration', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Concurrent Connect Organization',
      actor.id,
      0
    );
    const winnerToken = 'ATCT-newer-connect-secret';
    const winnerRepositoryUuid = '33333333-3333-4333-8333-333333333333';
    let winner: Awaited<ReturnType<typeof connectBitbucketWorkspaceAccessToken>> | undefined;
    mockSuccessfulProviderValidation({
      displayName: 'Stale Workspace',
      beforeRepositoriesResponse: async () => {
        mockSuccessfulProviderValidation({
          displayName: 'Current Workspace',
          repositoryUuid: winnerRepositoryUuid,
          repositoryName: 'Web',
          repositorySlug: 'web',
        });
        winner = await connectBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          accessToken: winnerToken,
        });
      },
    });

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: 'ATCT-stale-connect-secret',
      })
    ).rejects.toMatchObject({ code: 'credential_conflict' });
    if (!winner) throw new Error('Expected the newer connection to win');

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, winner.integrationId));
    const audits = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    if (!integration || !credential) throw new Error('Expected the winning connection');

    expect(integration).toEqual(
      expect.objectContaining({
        id: winner.integrationId,
        metadata: { displayName: 'Current Workspace' },
        repositories: [
          {
            id: winnerRepositoryUuid,
            name: 'Web',
            full_name: 'acme/web',
            private: true,
            default_branch: 'main',
          },
        ],
      })
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.message).toContain(winner.integrationId);
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        credentialPrivateKeys(),
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: credential.id,
          integrationId: winner.integrationId,
          organizationId: organization.id,
          credentialVersion: 1,
        })
      )
    ).toBe(winnerToken);
  });

  it('requires disconnect before replacing an existing OAuth integration', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Dormant OAuth Organization', actor.id, 0);
    const [oauthIntegration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        owned_by_user_id: null,
        created_by_user_id: actor.id,
        platform: 'bitbucket',
        integration_type: 'oauth',
        platform_account_id: WORKSPACE_UUID,
        platform_account_login: 'old-oauth-workspace',
        repository_access: 'all',
        integration_status: 'inactive',
        metadata: {},
      })
      .returning();
    if (!oauthIntegration) throw new Error('Expected dormant OAuth integration');
    mockSuccessfulProviderValidation();

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
      })
    ).rejects.toMatchObject({ code: 'credential_conflict' });

    await expect(
      db
        .select({ id: platform_integrations.id, type: platform_integrations.integration_type })
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([{ id: oauthIntegration.id, type: 'oauth' }]);
  });

  it('rotates the credential generation, replaces the cache, and drops prior consent', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Rotation Organization', actor.id, 0);
    mockSuccessfulProviderValidation();
    const grantId = 'c3e1599e-4917-4290-8545-53eb8599f17f';
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => grantId,
    });
    const [bound] = await db
      .select({
        connector: platform_integrations.created_by_user_id,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    expect(bound).toEqual({
      connector: actor.id,
      metadata: {
        displayName: 'Acme Workspace',
        workflowGrantId: grantId,
        workflowGrantSubjectId: expect.any(String),
      },
    });
    const [oldCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    if (!oldCredential) throw new Error('Expected initial credential');
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: '2026-06-01T00:00:00.000Z',
        auth_invalid_reason: 'provider_rejected',
      })
      .where(eq(platform_integrations.id, connected.integrationId));

    const replacementToken = 'ATCT-rotated-workspace-secret';
    const replacementRepositoryUuid = '33333333-3333-4333-8333-333333333333';
    mockSuccessfulProviderValidation({
      displayName: 'Acme Workspace Renamed',
      repositoryUuid: replacementRepositoryUuid,
      repositoryName: 'Web',
      repositorySlug: 'web',
      scopeHeader: 'pullrequest repository:write account webhook',
    });
    const rotated = await rotateBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId: connected.integrationId,
      accessToken: replacementToken,
    });

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    const audits = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    if (!integration || !credential) throw new Error('Expected rotated integration');
    const credentialProfile = BitbucketWorkspaceAccessTokenCredentialRowSchema.parse(credential);

    expect(rotated).toEqual({
      integrationId: connected.integrationId,
      workspace: {
        uuid: WORKSPACE_UUID,
        slug: 'acme',
        displayName: 'Acme Workspace Renamed',
      },
      credentialVersion: 2,
      repositoryCount: 1,
      validatedAt: expect.any(String),
      unexpectedScopes: [],
    });
    expect(credential.id).toBe(oldCredential.id);
    expect(credential.credential_version).toBe(2);
    expect(credential.token_encrypted).not.toBe(oldCredential.token_encrypted);
    expect(credential.provider_scopes).toEqual([
      'account',
      'pullrequest',
      'repository:write',
      'webhook',
    ]);
    expect(credential.expires_at).toBeNull();
    expect(new Date(credentialProfile.provider_verified_at).toISOString()).toBe(
      rotated.validatedAt
    );
    expect(new Date(credentialProfile.last_validated_at).toISOString()).toBe(rotated.validatedAt);
    expect(integration).toEqual(
      expect.objectContaining({
        auth_invalid_at: null,
        auth_invalid_reason: null,
        metadata: { displayName: 'Acme Workspace Renamed' },
        repositories: [
          {
            id: replacementRepositoryUuid,
            name: 'Web',
            full_name: 'acme/web',
            private: true,
            default_branch: 'main',
          },
        ],
      })
    );
    expect(new Date(integration.repositories_synced_at ?? '').toISOString()).toBe(
      rotated.validatedAt
    );

    const privateKeys = {
      active: {
        keyId: mockBitbucketCredentialEncryptionConfig.keyId,
        privateKeyPem: testKeyPair.privateKey,
      },
    };
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        privateKeys,
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: credential.id,
          integrationId: integration.id,
          organizationId: organization.id,
          credentialVersion: 2,
        })
      )
    ).toBe(replacementToken);
    expect(() =>
      decryptKeyedEnvelope(
        credential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        privateKeys,
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: credential.id,
          integrationId: integration.id,
          organizationId: organization.id,
          credentialVersion: 1,
        })
      )
    ).toThrow();

    expect(audits).toHaveLength(2);
    expect(audits.map(audit => audit.message)).toEqual([
      expect.stringContaining('connected'),
      expect.stringContaining('rotated'),
    ]);
    expect(JSON.stringify({ rotated, integration, credential, audits })).not.toContain(
      replacementToken
    );
  });

  it('binds reconnect consent to the reconnecting connector, with no orphan grant or rows', async () => {
    const manager = await insertTestUser();
    const connector = await insertTestUser();
    const organization = await createTestOrganization('Reconnect Organization', manager.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: connector.id,
      role: 'billing_manager',
    });
    const grants = ['d4e1599e-4917-4290-8545-53eb8599f17f', 'e5e1599e-4917-4290-8545-53eb8599f17f'];
    const createWorkflowGrant = jest.fn(async () => {
      const grant = grants.shift();
      if (!grant) throw new Error('Unexpected extra grant creation');
      return grant;
    });
    const rows = async () => {
      const integrations = await db
        .select({
          id: platform_integrations.id,
          connector: platform_integrations.created_by_user_id,
          metadata: platform_integrations.metadata,
        })
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id));
      const credentials = await db
        .select({ id: platform_access_token_credentials.id })
        .from(platform_access_token_credentials)
        .innerJoin(
          platform_integrations,
          eq(platform_access_token_credentials.platform_integration_id, platform_integrations.id)
        )
        .where(eq(platform_integrations.owned_by_organization_id, organization.id));
      return { integrations, credentials };
    };

    mockSuccessfulProviderValidation();
    const first = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: connector.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant,
    });
    expect(createWorkflowGrant).toHaveBeenCalledTimes(1);
    await expect(rows()).resolves.toMatchObject({
      integrations: [
        {
          id: first.integrationId,
          connector: connector.id,
          metadata: {
            displayName: 'Acme Workspace',
            workflowGrantId: 'd4e1599e-4917-4290-8545-53eb8599f17f',
          },
        },
      ],
      credentials: [{ id: expect.any(String) }],
    });

    // A refused second connect creates no grant and no row.
    mockSuccessfulProviderValidation();
    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: connector.id,
        accessToken: ACCESS_TOKEN,
        createWorkflowGrant,
      })
    ).rejects.toMatchObject({ code: 'credential_conflict' });
    expect(createWorkflowGrant).toHaveBeenCalledTimes(1);
    await expect(rows()).resolves.toMatchObject({
      integrations: [{ id: first.integrationId }],
      credentials: [{ id: expect.any(String) }],
    });

    // The manager who disables the connection is not its next grant subject: the
    // reconnecting connector is, and exactly one new grant binds the one new row.
    const retireWorkflowGrant = jest.fn(async () => {});
    await disconnectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: manager.id,
      integrationId: first.integrationId,
      authority: 'member',
      retireWorkflowGrant,
    });
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
    expect(retireWorkflowGrant).toHaveBeenCalledWith('d4e1599e-4917-4290-8545-53eb8599f17f');
    await expect(rows()).resolves.toEqual({ integrations: [], credentials: [] });
    await expect(
      db
        .select({ id: platform_access_token_credentials.id })
        .from(platform_access_token_credentials)
        .where(eq(platform_access_token_credentials.platform_integration_id, first.integrationId))
    ).resolves.toEqual([]);

    mockSuccessfulProviderValidation();
    const second = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: connector.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant,
    });
    expect(second.integrationId).not.toBe(first.integrationId);
    expect(createWorkflowGrant).toHaveBeenCalledTimes(2);
    await expect(rows()).resolves.toMatchObject({
      integrations: [
        {
          id: second.integrationId,
          connector: connector.id,
          metadata: {
            displayName: 'Acme Workspace',
            workflowGrantId: 'e5e1599e-4917-4290-8545-53eb8599f17f',
            workflowGrantSubjectId: connector.id,
          },
        },
      ],
      credentials: [{ id: expect.any(String) }],
    });
  });

  it('retires the enrolled grant before the disconnect delete, and keeps both on a failure', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Grant Retirement Organization', actor.id, 0);
    const grantId = 'a6e1599e-4917-4290-8545-53eb8599f17f';
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => grantId,
    });
    const integrationRows = () =>
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId));
    const unavailable = new Error('retirement unavailable');
    const failing = jest.fn(async () => {
      throw unavailable;
    });

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        authority: 'member',
        retireWorkflowGrant: failing,
      })
    ).rejects.toBe(unavailable);
    expect(failing).toHaveBeenCalledWith(grantId);
    // The row and the grant id it binds survive for the retry.
    await expect(integrationRows()).resolves.toEqual([{ id: connected.integrationId }]);
    await expect(
      db
        .select({ metadata: platform_integrations.metadata })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId))
    ).resolves.toEqual([
      {
        metadata: {
          displayName: 'Acme Workspace',
          workflowGrantId: grantId,
          workflowGrantSubjectId: expect.any(String),
        },
      },
    ]);

    const retired = jest.fn(async () => {});
    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        authority: 'member',
        retireWorkflowGrant: retired,
      })
    ).resolves.toEqual({ integrationId: connected.integrationId });
    expect(retired).toHaveBeenCalledWith(grantId);
    expect(retired).toHaveBeenCalledTimes(1);
    await expect(integrationRows()).resolves.toEqual([]);
  });

  it('reports incomplete disconnect as unusable without invalidating the credential needed to retry cleanup', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Disconnect Recovery', actor.id, 0);
    mockSuccessfulProviderValidation();
    const grantId = crypto.randomUUID();
    const { integrationId } = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => grantId,
    });
    await expect(getBitbucketCodeReviewerReadiness(organization.id)).resolves.toMatchObject({
      ready: true,
    });
    const retireWorkflowGrant = jest.fn(async () => {});
    const cleanup = jest
      .fn(async () => {
        const [row] = await db
          .select({ invalidated: platform_integrations.auth_invalid_at })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, integrationId));
        expect(row?.invalidated).toBeNull();
      })
      .mockRejectedValueOnce(new Error('cleanup unavailable'));
    const input = {
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId,
      authority: 'member' as const,
      beforeDisconnect: cleanup,
      retireWorkflowGrant,
    };
    await expect(disconnectBitbucketWorkspaceAccessToken(input)).rejects.toThrow(
      'cleanup unavailable'
    );
    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'reconnect_required',
      recoveryAction: 'disconnect_and_connect',
      invalidatedAt: null,
    });
    await expect(
      readCachedBitbucketWorkspaceAccessTokenRepositories({ organizationId: organization.id })
    ).resolves.toEqual({ status: 'reconnect_required' });
    await expect(getBitbucketCodeReviewerReadiness(organization.id)).resolves.toMatchObject({
      ready: false,
    });
    await expect(disconnectBitbucketWorkspaceAccessToken(input)).resolves.toEqual({
      integrationId,
    });
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(retireWorkflowGrant).toHaveBeenCalledTimes(1);
    await expect(getBitbucketWorkspaceAccessTokenStatus(organization.id)).resolves.toMatchObject({
      status: 'not_connected',
    });
  });

  it('settles a grant whose connect transaction then fails, without hiding the failure', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Failed Connect Organization', actor.id, 0);
    const grantId = 'b6e1599e-4917-4290-8545-53eb8599f17f';
    mockSuccessfulProviderValidation();
    mockCreateAuditLog.mockRejectedValueOnce(new Error('audit write failed'));

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
        createWorkflowGrant: async () => grantId,
      })
    ).rejects.toThrow('audit write failed');
    await expect(
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([]);
    // The unbound grant is not blindly retired: a durable retirement intent stands for it, so
    // the drain retires it once UTS confirms and an ambiguous commit can never lose it.
    await expect(
      db.query.bitbucket_grant_retirement_intents.findFirst({
        where: eq(bitbucket_grant_retirement_intents.grant_id, grantId),
      })
    ).resolves.toMatchObject({ grant_id: grantId, organization_id: organization.id });

    // A second ambiguous failure settles the same way and never replaces the connect failure.
    mockSuccessfulProviderValidation();
    mockCreateAuditLog.mockRejectedValueOnce(new Error('audit write failed again'));
    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
        createWorkflowGrant: async () => grantId,
      })
    ).rejects.toThrow('audit write failed again');
  });

  it('never blindly retires on an ambiguous rotation: the bound grant stays, the new one settles by intent', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Ambiguous Rotation Organization',
      actor.id,
      0
    );
    const previousGrantId = 'c6e1599e-4917-4290-8545-53eb8599f17f';
    const createdGrantId = 'd6e1599e-4917-4290-8545-53eb8599f17f';
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      createWorkflowGrant: async () => previousGrantId,
    });
    mockSuccessfulProviderValidation();
    mockCreateAuditLog.mockRejectedValueOnce(new Error('audit write failed'));
    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: 'ATCT-ambiguous-rotation-secret',
        createWorkflowGrant: async () => createdGrantId,
      })
    ).rejects.toThrow('audit write failed');
    // The transaction error does not prove rollback, so nothing is retired blindly: the row
    // still binds the previous grant, no retirement intent names it, and the unbound new grant
    // stands as a durable intent for binding-aware settlement.
    const [integration] = await db
      .select({ metadata: platform_integrations.metadata })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    expect(integration?.metadata).toMatchObject({ workflowGrantId: previousGrantId });
    await expect(
      db.query.bitbucket_grant_retirement_intents.findFirst({
        where: eq(bitbucket_grant_retirement_intents.grant_id, previousGrantId),
      })
    ).resolves.toBeUndefined();
    await expect(
      db.query.bitbucket_grant_retirement_intents.findFirst({
        where: eq(bitbucket_grant_retirement_intents.grant_id, createdGrantId),
      })
    ).resolves.toMatchObject({ grant_id: createdGrantId });
  });

  it('rolls back credential, cache, invalidation, and audit when rotation audit writing fails', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Audit Rollback Organization', actor.id, 0);
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: '2026-06-01T00:00:00.000Z',
        auth_invalid_reason: 'provider_rejected',
      })
      .where(eq(platform_integrations.id, connected.integrationId));
    const [integrationBefore] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    const [credentialBefore] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    if (!integrationBefore || !credentialBefore) throw new Error('Expected connected integration');

    mockSuccessfulProviderValidation({
      displayName: 'Must Roll Back',
      repositoryUuid: '88888888-8888-4888-8888-888888888888',
      repositoryName: 'Rollback',
      repositorySlug: 'rollback',
    });
    mockCreateAuditLog.mockRejectedValueOnce(new Error('audit write failed'));

    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: 'ATCT-audit-rollback-secret',
      })
    ).rejects.toThrow('audit write failed');

    const [integrationAfter] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    const [credentialAfter] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    const audits = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));

    expect(credentialAfter).toEqual(credentialBefore);
    expect(integrationAfter).toEqual(integrationBefore);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.message).toContain('connected');
  });

  it('preserves the winning rotation when the credential generation changes during validation', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Concurrent Rotation Organization',
      actor.id,
      0
    );
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const winnerToken = 'ATCT-winning-rotation-secret';
    const winnerRepositoryUuid = '44444444-4444-4444-8444-444444444444';
    let winner: Awaited<ReturnType<typeof rotateBitbucketWorkspaceAccessToken>> | undefined;
    mockSuccessfulProviderValidation({
      displayName: 'Stale Rotation Workspace',
      beforeRepositoriesResponse: async () => {
        mockSuccessfulProviderValidation({
          displayName: 'Winning Rotation Workspace',
          repositoryUuid: winnerRepositoryUuid,
          repositoryName: 'Worker',
          repositorySlug: 'worker',
        });
        winner = await rotateBitbucketWorkspaceAccessToken({
          organizationId: organization.id,
          actorUserId: actor.id,
          integrationId: connected.integrationId,
          accessToken: winnerToken,
        });
      },
    });

    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: 'ATCT-stale-rotation-secret',
      })
    ).rejects.toMatchObject({ code: 'credential_conflict' });
    if (!winner) throw new Error('Expected the newer rotation to win');

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );
    const audits = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    if (!integration || !credential) throw new Error('Expected the winning rotation');

    expect(credential.credential_version).toBe(winner.credentialVersion);
    expect(integration).toEqual(
      expect.objectContaining({
        metadata: { displayName: 'Winning Rotation Workspace' },
        repositories: [
          {
            id: winnerRepositoryUuid,
            name: 'Worker',
            full_name: 'acme/worker',
            private: true,
            default_branch: 'main',
          },
        ],
      })
    );
    expect(audits).toHaveLength(2);
    expect(audits.map(audit => audit.message)).toEqual([
      expect.stringContaining('connected'),
      expect.stringContaining('rotated'),
    ]);
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        credentialPrivateKeys(),
        buildBitbucketWorkspaceAccessTokenAad({
          credentialId: credential.id,
          integrationId: connected.integrationId,
          organizationId: organization.id,
          credentialVersion: winner.credentialVersion,
        })
      )
    ).toBe(winnerToken);
  });

  it('preserves the current credential and cache when replacement validation fails', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Validation Failure Organization',
      actor.id,
      0
    );
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const [integrationBefore] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integrationId));
    const [credentialBefore] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );

    const rejectedToken = 'ATCT-rejected-rotation-secret';
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(
      Response.json(
        {
          pagelen: 2,
          values: [{ workspace: { uuid: `{${WORKSPACE_UUID}}`, slug: 'acme' } }],
        },
        {
          headers: {
            'X-Credential-Type': 'oauth2',
            'X-OAuth-Scopes': 'account repository repository:write pullrequest webhook',
          },
        }
      )
    );

    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: rejectedToken,
      })
    ).rejects.toMatchObject({ code: 'credential_type_invalid' });

    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId))
    ).resolves.toEqual([integrationBefore]);
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
        )
    ).resolves.toEqual([credentialBefore]);
    await expect(
      db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organization.id))
    ).resolves.toHaveLength(1);
  });

  it('preserves the current integration when replacement encryption fails', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Encryption Failure Organization',
      actor.id,
      0
    );
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const integrationsBefore = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organization.id));
    const credentialsBefore = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );

    mockSuccessfulProviderValidation({ displayName: 'Replacement Workspace' });
    mockBitbucketCredentialEncryptionConfig.publicKey =
      Buffer.from('not-an-rsa-public-key').toString('base64');
    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: 'ATCT-unencrypted-replacement-secret',
      })
    ).rejects.toMatchObject({ code: 'encryption_failed' });

    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual(integrationsBefore);
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
        )
    ).resolves.toEqual(credentialsBefore);
    expect(integrationsBefore).toEqual([expect.objectContaining({ id: connected.integrationId })]);
    await expect(
      db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organization.id))
    ).resolves.toHaveLength(1);
  });

  it('atomically audits disconnect and cascades the organization credential', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Disconnect Organization', actor.id, 0);
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        authority: 'member',
      })
    ).resolves.toEqual({ integrationId: connected.integrationId });

    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId))
    ).resolves.toEqual([]);
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
        )
    ).resolves.toEqual([]);
    const audits = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    expect(audits).toHaveLength(2);
    expect(audits[1]).toEqual(
      expect.objectContaining({
        action: 'organization.settings.change',
        actor_id: actor.id,
        message: expect.stringContaining('disconnected'),
      })
    );
    expect(audits[1]?.message).toContain(connected.integrationId);
    expect(audits[1]?.message).toContain(WORKSPACE_UUID);
    expect(JSON.stringify(audits)).not.toContain(ACCESS_TOKEN);
  });

  it('revalidates the current organization role inside the locked mutation transaction', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Role Revalidation Organization',
      actor.id,
      0
    );
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });
    const [credentialBefore] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
      );

    mockSuccessfulProviderValidation({
      beforeRepositoriesResponse: async () => {
        await db
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organization.id),
              eq(organization_memberships.kilo_user_id, actor.id)
            )
          );
      },
    });
    await expect(
      rotateBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        integrationId: connected.integrationId,
        accessToken: 'ATCT-role-revalidation-secret',
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });

    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          eq(platform_access_token_credentials.platform_integration_id, connected.integrationId)
        )
    ).resolves.toEqual([credentialBefore]);
    await expect(
      db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organization.id))
    ).resolves.toHaveLength(1);
  });

  it('allows a current unblocked billing manager to connect and records that actor', async () => {
    const organizationOwner = await insertTestUser();
    const actor = await insertTestUser();
    const organization = await createTestOrganization(
      'Billing Manager Organization',
      organizationOwner.id,
      0
    );
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: actor.id,
      role: 'billing_manager',
    });
    mockSuccessfulProviderValidation();

    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
    });

    const [audit] = await db
      .select()
      .from(organization_audit_logs)
      .where(eq(organization_audit_logs.organization_id, organization.id));
    expect(connected.workspace.uuid).toBe(WORKSPACE_UUID);
    expect(audit).toEqual(expect.objectContaining({ actor_id: actor.id }));
  });

  it('refuses to issue a credential to a platform admin without a membership', async () => {
    const organizationOwner = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    const organization = await createTestOrganization(
      'Platform Admin Organization',
      organizationOwner.id,
      0
    );
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([]);
  });

  it('runs pre-disconnect effects only after a direct manager role is confirmed', async () => {
    const parentOwner = await insertTestUser();
    const inheritedManager = await insertTestUser();
    const directManager = await insertTestUser();
    const parent = await createTestOrganization('Inherited Parent', parentOwner.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: inheritedManager.id,
      role: 'billing_manager',
    });
    const organization = await createTestOrganization(
      'Inherited Child Organization',
      directManager.id,
      0
    );
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, organization.id));
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: directManager.id,
      accessToken: ACCESS_TOKEN,
    });
    const integrationRows = () =>
      db
        .select({ id: platform_integrations.id })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integrationId));
    const beforeDisconnect = jest.fn(async (): Promise<void> => {
      await expect(integrationRows()).resolves.toEqual([{ id: connected.integrationId }]);
    });

    // A parent-organization billing role passes the procedure boundary but is
    // not a direct membership, so nothing may run before the refusal.
    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: inheritedManager.id,
        integrationId: connected.integrationId,
        authority: 'member',
        beforeDisconnect,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(beforeDisconnect).not.toHaveBeenCalled();
    await expect(integrationRows()).resolves.toEqual([{ id: connected.integrationId }]);

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: directManager.id,
        integrationId: connected.integrationId,
        authority: 'member',
        beforeDisconnect,
      })
    ).resolves.toEqual({ integrationId: connected.integrationId });
    expect(beforeDisconnect).toHaveBeenCalledTimes(1);
    await expect(integrationRows()).resolves.toEqual([]);
  });

  it('rechecks the staff role, not a membership, for a staff-admitted disconnect', async () => {
    const organizationOwner = await insertTestUser();
    const staff = await insertTestUser({ is_admin: true });
    const organization = await createTestOrganization(
      'Staff Disconnect Organization',
      organizationOwner.id,
      0
    );
    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: organizationOwner.id,
      accessToken: ACCESS_TOKEN,
    });
    const beforeDisconnect = jest.fn(async (): Promise<void> => {});

    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: staff.id,
        integrationId: connected.integrationId,
        authority: 'member',
        beforeDisconnect,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });

    await db.update(kilocode_users).set({ is_admin: false }).where(eq(kilocode_users.id, staff.id));
    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: staff.id,
        integrationId: connected.integrationId,
        authority: 'staff',
        beforeDisconnect,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(beforeDisconnect).not.toHaveBeenCalled();

    await db.update(kilocode_users).set({ is_admin: true }).where(eq(kilocode_users.id, staff.id));
    await expect(
      disconnectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: staff.id,
        integrationId: connected.integrationId,
        authority: 'staff',
        beforeDisconnect,
      })
    ).resolves.toEqual({ integrationId: connected.integrationId });
    expect(beforeDisconnect).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid organization ID before authority or provider access', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: 'not-an-organization-uuid',
        actorUserId: 'unresolved-actor',
        accessToken: ACCESS_TOKEN,
      })
    ).rejects.toMatchObject({ code: 'invalid_organization_id' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a blocked organization owner before sending the credential to Bitbucket', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Blocked Owner Organization', actor.id, 0);
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'policy_violation' })
      .where(eq(kilocode_users.id, actor.id));
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([]);
  });

  it('rejects an organization owner whose block timestamp is set before sending the credential', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('Timestamp Owner Organization', actor.id, 0);
    await db
      .update(kilocode_users)
      .set({ blocked_at: '2026-01-15T12:00:00.000Z' })
      .where(eq(kilocode_users.id, actor.id));
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(
      connectBitbucketWorkspaceAccessToken({
        organizationId: organization.id,
        actorUserId: actor.id,
        accessToken: ACCESS_TOKEN,
      })
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, organization.id))
    ).resolves.toEqual([]);
  });
});

describe('Bitbucket Workspace Access Token KMS writer', () => {
  beforeEach(() => {
    mockCreateAuditLog.mockImplementation(actualCreateAuditLog);
    // No RSA key: any write that reaches the RSA path fails as `encryption_failed`.
    mockBitbucketCredentialEncryptionConfig.keyId = '';
    mockBitbucketCredentialEncryptionConfig.publicKey = '';
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.delete(organization_audit_logs);
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  it('connects and rotates under scm-oauth so the reader opens each generation with no RSA key', async () => {
    const actor = await insertTestUser();
    const organization = await createTestOrganization('KMS Organization', actor.id, 0);
    const kms = fakeGcpKms();
    const kmsEncrypter = createWebKmsEncrypter('scm-oauth', kms.options);
    const reader = fakeScmOauthReader(kms);
    const readCredential = async (integrationId: string) => {
      const [credential] = await db
        .select()
        .from(platform_access_token_credentials)
        .where(eq(platform_access_token_credentials.platform_integration_id, integrationId));
      if (!credential) throw new Error('Expected a Workspace Access Token credential');
      return credential;
    };

    mockSuccessfulProviderValidation();
    const connected = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      kmsEncrypter,
    });
    const first = await readCredential(connected.integrationId);
    const aad = (credentialVersion: number) =>
      buildBitbucketWorkspaceAccessTokenAad({
        credentialId: first.id,
        integrationId: connected.integrationId,
        organizationId: organization.id,
        credentialVersion,
      });
    expect(JSON.parse(first.token_encrypted)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    await expect(reader.decrypt(first.token_encrypted, aad(1))).resolves.toBe(ACCESS_TOKEN);

    mockSuccessfulProviderValidation();
    await rotateBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      integrationId: connected.integrationId,
      accessToken: 'ATCT-rotated-workspace-secret',
      kmsEncrypter,
    });
    const rotated = await readCredential(connected.integrationId);
    await expect(reader.decrypt(rotated.token_encrypted, aad(2))).resolves.toBe(
      'ATCT-rotated-workspace-secret'
    );
    await expect(reader.decrypt(rotated.token_encrypted, aad(1))).rejects.toThrow();
  });

  it('maps a KMS failure to encryption_failed and writes no row, even with an RSA key configured', async () => {
    mockBitbucketCredentialEncryptionConfig.keyId = 'bitbucket-workspace-token-key-v1';
    mockBitbucketCredentialEncryptionConfig.publicKey = Buffer.from(testKeyPair.publicKey).toString(
      'base64'
    );
    const actor = await insertTestUser();
    const organization = await createTestOrganization('KMS Failure Organization', actor.id, 0);
    const kms = fakeGcpKms();
    kms.failWith(503);
    mockSuccessfulProviderValidation();

    const failure = await connectBitbucketWorkspaceAccessToken({
      organizationId: organization.id,
      actorUserId: actor.id,
      accessToken: ACCESS_TOKEN,
      kmsEncrypter: createWebKmsEncrypter('scm-oauth', kms.options),
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'encryption_failed' });
    expect(failure).not.toHaveProperty('cause');
    await expect(db.select().from(platform_access_token_credentials)).resolves.toEqual([]);
    await expect(db.select().from(platform_integrations)).resolves.toEqual([]);
  });
});
