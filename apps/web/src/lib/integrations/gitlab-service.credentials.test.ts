/* eslint-disable drizzle/enforce-delete-with-where */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_access_token_credentials,
  platform_integrations,
  work_grant_root_retirements,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { decryptKeyedEnvelope } from '@kilocode/encryption';
import {
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import type * as GitLabAdapter from '@/lib/integrations/platforms/gitlab/adapter';
import {
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRequestError,
  GitLabProjectAccessTokenRevocationError,
  GITLAB_ACCESS_LEVELS,
} from '@/lib/integrations/platforms/gitlab/adapter';
import type * as GitLabService from './gitlab-service';
import type * as GitLabProjectTokenHandles from './platforms/gitlab/project-token-handles';
import type * as ForgeGrantModule from '@/lib/integrations/platforms/gitlab/forge-grant';
import type * as GitForgeGrantsModule from '@/lib/integrations/platforms/git-forge-grants';
import type * as AgentConfigsModule from '@/lib/agent-config/db/agent-configs';
import { GITLAB_RECONNECT_REQUIRED_MESSAGE } from '@/lib/integrations/platforms/gitlab/credential-errors';
import type { fetchGitLabCredential as FetchGitLabCredential } from '@/lib/integrations/platforms/gitlab/credential-broker-client';
import { isPlatformIntegrationSuspended } from './core/health';

const mockValidatePersonalAccessToken = jest.fn<typeof GitLabAdapter.validatePersonalAccessToken>();
const mockFetchGitLabProjects = jest.fn<typeof GitLabAdapter.fetchGitLabProjects>();
const mockCreateProjectAccessToken = jest.fn<typeof GitLabAdapter.createProjectAccessToken>();
const mockGetToken = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRotateProjectAccessToken = jest.fn<typeof GitLabAdapter.rotateProjectAccessToken>();
const mockValidateProjectAccessToken = jest.fn<typeof GitLabAdapter.validateProjectAccessToken>();
const mockRevokeProjectAccessToken = jest.fn<typeof GitLabAdapter.revokeProjectAccessToken>();
const mockCreateGitForgeGrant = jest.fn<typeof GitForgeGrantsModule.createGitForgeGrant>();
const mockFetchGitLabProjectAccessLevel =
  jest.fn<typeof GitLabAdapter.fetchGitLabProjectAccessLevel>();
const mockFetchGitLabCredential = jest.fn<typeof FetchGitLabCredential>();
const mockResetCodeReviewConfigForOwner =
  jest.fn<(owner: unknown, platform: string) => Promise<void>>();

jest.mock('next/headers', () => ({ headers: () => Promise.resolve(new Headers()) }));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<typeof GitLabAdapter>('@/lib/integrations/platforms/gitlab/adapter'),
  validatePersonalAccessToken: mockValidatePersonalAccessToken,
  fetchGitLabProjects: mockFetchGitLabProjects,
  createProjectAccessToken: mockCreateProjectAccessToken,
  getProjectAccessToken: mockGetToken,
  rotateProjectAccessToken: mockRotateProjectAccessToken,
  validateProjectAccessToken: mockValidateProjectAccessToken,
  revokeProjectAccessToken: mockRevokeProjectAccessToken,
  fetchGitLabProjectAccessLevel: mockFetchGitLabProjectAccessLevel,
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => {
  const actual = jest.requireActual<typeof AgentConfigsModule>(
    '@/lib/agent-config/db/agent-configs'
  );
  return {
    ...actual,
    resetCodeReviewConfigForOwner: mockResetCodeReviewConfigForOwner,
  };
});

jest.mock('@/lib/integrations/platforms/gitlab/credential-broker-client', () => ({
  fetchGitLabCredential: mockFetchGitLabCredential,
}));

jest.mock('@/lib/integrations/platforms/git-forge-grants', () => ({
  ...jest.requireActual<typeof GitForgeGrantsModule>(
    '@/lib/integrations/platforms/git-forge-grants'
  ),
  createGitForgeGrant: (...args: Parameters<typeof GitForgeGrantsModule.createGitForgeGrant>) =>
    mockCreateGitForgeGrant(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/forge-grant', () => ({
  ...jest.requireActual<typeof ForgeGrantModule>('@/lib/integrations/platforms/gitlab/forge-grant'),
  gitLabForgeBearer: jest.fn(async () => ({
    kind: 'token',
    token: 'grant-proof',
    actor: { userId: 'fixture-user' },
  })),
}));

const KEY_ID = 'gitlab-service-test-key';
const keyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: KEY_ID,
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(keyPair.publicKey).toString('base64'),
}));

let connectWithPAT: typeof GitLabService.connectWithPAT;
let getValidGitLabToken: typeof GitLabService.getValidGitLabToken;
let getValidGitLabProjectAccessToken: typeof GitLabService.getValidGitLabProjectAccessToken;
let getOrCreateProjectAccessToken: typeof GitLabService.getOrCreateProjectAccessToken;
let enrollSelectedGitLabProjects: typeof GitLabService.enrollSelectedGitLabProjects;
let removeStoredProjectAccessToken: typeof GitLabProjectTokenHandles.removeStoredProjectAccessToken;
let retireProjectCredentialsForReplacedAccount: typeof GitLabProjectTokenHandles.retireProjectCredentialsForReplacedAccount;
let listProjectIdsWithStoredTokens: typeof GitLabProjectTokenHandles.listProjectIdsWithStoredTokens;
let describeSettlementFailure: typeof GitLabProjectTokenHandles.describeSettlementFailure;
let classifyCredentialResolutionFailure: typeof GitLabProjectTokenHandles.classifyCredentialResolutionFailure;
let settleUnrevokedProjectTokenHandlesForInstance: typeof GitLabProjectTokenHandles.settleUnrevokedProjectTokenHandlesForInstance;
let disconnectGitLabIntegration: typeof GitLabService.disconnectGitLabIntegration;
let settleStoredProjectTokens: typeof GitLabService.settleStoredProjectTokens;
let isProjectAccessTokenExpired: typeof GitLabService.isProjectAccessTokenExpired;

const validationResult = {
  valid: true,
  user: {
    id: 123,
    username: 'gitlab-user',
    name: 'GitLab User',
    email: 'gitlab-user@example.com',
    avatar_url: 'https://gitlab.com/avatar.png',
    web_url: 'https://gitlab.com/gitlab-user',
  },
  tokenInfo: {
    id: 456,
    name: 'Kilo PAT',
    scopes: ['api'],
    expiresAt: '2027-07-13',
    active: true,
    lastUsedAt: null,
  },
};

describe('GitLab encrypted credential persistence', () => {
  beforeAll(async () => {
    ({
      connectWithPAT,
      getValidGitLabToken,
      getValidGitLabProjectAccessToken,
      getOrCreateProjectAccessToken,
      enrollSelectedGitLabProjects,
      disconnectGitLabIntegration,
      settleStoredProjectTokens,
      isProjectAccessTokenExpired,
    } = await import('./gitlab-service'));
    ({
      removeStoredProjectAccessToken,
      retireProjectCredentialsForReplacedAccount,
      listProjectIdsWithStoredTokens,
      describeSettlementFailure,
      classifyCredentialResolutionFailure,
      settleUnrevokedProjectTokenHandlesForInstance,
    } = await import('./platforms/gitlab/project-token-handles'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockValidatePersonalAccessToken.mockResolvedValue(validationResult);
    mockFetchGitLabProjects.mockResolvedValue([]);
    mockCreateProjectAccessToken.mockResolvedValue({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture00',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    mockRotateProjectAccessToken.mockResolvedValue({
      id: 778,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture04',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    mockGetToken.mockResolvedValue({
      id: 777,
      name: 'Kilo Code Review Bot',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    mockValidateProjectAccessToken.mockResolvedValue({ status: 'valid' });
    mockRevokeProjectAccessToken.mockResolvedValue();
    mockFetchGitLabCredential.mockImplementation(async (_actor, selector) => ({
      status: 'available' as const,
      token: selector.credential === 'integration' ? 'glpat-primary-token' : 'glpat-fixture00',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: false,
    }));
    mockResetCodeReviewConfigForOwner.mockResolvedValue();
    mockFetchGitLabProjectAccessLevel.mockResolvedValue(GITLAB_ACCESS_LEVELS.MAINTAINER);
  });

  afterEach(async () => {
    await db.delete(platform_oauth_credentials);
    await db.delete(platform_access_token_credentials);
    await db.delete(platform_integrations);
    await db.delete(organization_memberships);
    await db.delete(organizations);
    await db.delete(kilocode_users);
  });

  it('does not provision or fall back to the integration credential when the workflow read is refused', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'gitlab-fixture-pat',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockFetchGitLabCredential.mockClear();
    mockFetchGitLabCredential.mockResolvedValueOnce({ status: 'reconnect_required' });
    await expect(
      getValidGitLabProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockFetchGitLabCredential.mock.calls).toEqual([
      [
        { userId: user.id },
        { credential: 'project-exact', integrationId: integration.id, projectId: '42' },
      ],
    ]);
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
    expect(mockRotateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('stores a new personal PAT only in its encrypted row with supplier evidence', async () => {
    const user = await insertTestUser();
    const plaintextToken = 'glpat-new-personal-token';

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      plaintextToken,
      'https://GitLab.COM/',
      user.id
    );

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, result.integration.id));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, result.integration.id));

    expect(integration).toEqual(
      expect.objectContaining({
        owned_by_user_id: user.id,
        integration_type: 'pat',
        metadata: expect.objectContaining({
          gitlab_instance_url: 'https://gitlab.com',
        }),
      })
    );
    expect(integration.metadata).not.toHaveProperty('auth_type');
    expect(integration.metadata).not.toHaveProperty('access_token');
    expect(credential).toEqual(
      expect.objectContaining({
        provider_credential_type: 'personal_access_token',
        provider_resource_id: null,
        provider_base_url: 'https://gitlab.com',
        authorized_by_user_id: user.id,
        provider_metadata: {
          providerCredentialId: '456',
          expiresOn: '2027-07-13',
        },
        provider_scopes: ['api'],
        credential_version: 1,
        provider_verified_at: expect.any(String),
        last_validated_at: expect.any(String),
      })
    );
    expect(credential.token_encrypted).not.toContain(plaintextToken);
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId: KEY_ID, privateKeyPem: keyPair.privateKey } },
        buildGitLabPersonalAccessTokenAad({
          credentialId: credential.id,
          integrationId: integration.id,
          providerBaseUrl: 'https://gitlab.com',
          owner: { type: 'user', id: user.id },
          authorizedByUserId: user.id,
          credentialVersion: 1,
        })
      )
    ).toBe(plaintextToken);
    expect(
      await db
        .select()
        .from(platform_access_token_credentials)
        .where(isNull(platform_access_token_credentials.provider_resource_id))
    ).toHaveLength(1);
  });

  it('stores PAT and project tokens only in encrypted rows', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );

    expect(updatedIntegration.metadata).not.toHaveProperty('access_token');
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
    expect(credentials).toEqual([
      expect.objectContaining({
        provider_credential_type: 'personal_access_token',
        token_encrypted: expect.any(String),
      }),
      expect.objectContaining({
        provider_credential_type: 'project_access_token',
        provider_resource_id: '42',
        token_encrypted: expect.any(String),
      }),
    ]);
  });

  it('creates a new project credential when only stale legacy metadata remains', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    // Stale plaintext left behind from before the credential-encryption
    // migration's scrub ran. There is no encrypted row for this project, so
    // it must never be trusted or reused.
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [integrationWithStaleMetadata] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      getOrCreateProjectAccessToken(integrationWithStaleMetadata, 42, { userId: user.id })
    ).resolves.toBe('glpat-fixture00');
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockFetchGitLabCredential).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ credential: 'project-exact' })
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(eq(platform_access_token_credentials.provider_resource_id, '42'))
    ).resolves.toEqual([
      expect.objectContaining({
        provider_resource_id: '42',
        token_encrypted: expect.any(String),
      }),
    ]);
  });

  it('revokes a legacy metadata-only project token before dropping its entry', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [integrationWithStaleMetadata] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      removeStoredProjectAccessToken(integrationWithStaleMetadata, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({ outcome: 'removed' });

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      991,
      'https://gitlab.com',
      undefined
    );
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updatedIntegration.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
  });

  it('revokes the legacy token id as well when the encrypted row holds a different one', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [integrationWithLegacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      removeStoredProjectAccessToken(integrationWithLegacy, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({ outcome: 'removed' });

    expect(mockRevokeProjectAccessToken.mock.calls).toEqual([
      ['glpat-primary-token', 42, 777, 'https://gitlab.com'],
      ['glpat-primary-token', 42, 991, 'https://gitlab.com'],
    ]);
    expect(
      await db
        .select()
        .from(platform_access_token_credentials)
        .where(eq(platform_access_token_credentials.provider_resource_id, '42'))
    ).toEqual([]);
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updatedIntegration.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
  });

  it('keeps a legacy metadata-only entry when GitLab does not settle its revocation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [integrationWithStaleMetadata] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(
        42,
        403,
        'GitLab revoke Project Access Token failed: 403'
      )
    );

    await expect(
      removeStoredProjectAccessToken(integrationWithStaleMetadata, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({ outcome: 'retained', retryable: false, reason: 'provider_rejected' });

    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updatedIntegration.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '42': expect.objectContaining({ token_id: 991 }) },
      })
    );
  });

  it('keeps every stored handle when the stored instance URL is not a string', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          gitlab_instance_url: 42,
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [unreadableInstance] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      removeStoredProjectAccessToken(unreadableInstance, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({
      outcome: 'retained',
      retryable: false,
      reason: 'stored_instance_unusable',
    });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credentials).toHaveLength(1);
    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '42': expect.objectContaining({ token_id: 991 }) },
      })
    );
  });

  it('keeps every stored handle when the stored instance URL cannot be normalized', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          gitlab_instance_url: 'http://plain.example',
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [invalidInstance] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      removeStoredProjectAccessToken(invalidInstance, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({
      outcome: 'retained',
      retryable: false,
      reason: 'stored_instance_unusable',
    });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credentials).toHaveLength(1);
    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '42': expect.objectContaining({ token_id: 991 }) },
      })
    );
  });

  it('drops a legacy project token entry that names no revocable id', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [integrationWithLegacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      removeStoredProjectAccessToken(integrationWithLegacy, 42, {
        userToken: 'glpat-primary-token',
      })
    ).resolves.toEqual({ outcome: 'scrubbed' });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updatedIntegration.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
  });

  it.each([
    [
      'integration',
      (integration: PlatformIntegration, userId: string) =>
        getValidGitLabToken(integration, { userId }),
    ],
    [
      'project',
      (integration: PlatformIntegration, userId: string) =>
        getValidGitLabProjectAccessToken(integration, 42, { userId }),
    ],
  ])('rejects a %s credential resolved for a different GitLab instance', async (_kind, resolve) => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockFetchGitLabCredential.mockResolvedValueOnce({
      status: 'available',
      token: 'must-not-be-returned',
      instanceUrl: 'https://other-gitlab.example.com',
      glabIsOAuth2: false,
    });

    await expect(resolve(integration, user.id)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'GitLab integration changed while resolving credentials',
    });
  });

  it('replaces a same-instance PAT in the stable row and preserves project credentials', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, initial.integration.id));
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    const legacyProjectToken = {
      token_id: 999,
      token: 'glpat-project-token',
      expires_at: '2027-07-13',
      created_at: '2026-07-13T00:00:00.000Z',
      name: 'Kilo Code Review Bot',
    };

    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: { '99': legacyProjectToken },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: {
        providerCredentialId: '999',
        expiresOn: '2027-07-13',
      },
      provider_scopes: ['api'],
    });
    await db.insert(platform_oauth_credentials).values({
      platform_integration_id: initial.integration.id,
      authorized_by_user_id: user.id,
      provider_subject_id: '123',
      provider_subject_login: 'gitlab-user',
      provider_base_url: 'https://gitlab.com',
      access_token_encrypted: 'obsolete-oauth-token',
    });

    const replacementToken = 'glpat-replacement-token';
    await connectWithPAT(
      { type: 'user', id: user.id },
      replacementToken,
      'https://gitlab.com/',
      user.id
    );

    const [primaryCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
          isNull(platform_access_token_credentials.provider_resource_id)
        )
      );
    const [projectCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '99'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    const oauthCredentials = await db
      .select()
      .from(platform_oauth_credentials)
      .where(eq(platform_oauth_credentials.platform_integration_id, initial.integration.id));

    expect(primaryCredential.id).toBe(initialCredential.id);
    expect(primaryCredential.credential_version).toBe(2);
    expect(
      decryptKeyedEnvelope(
        primaryCredential.token_encrypted,
        GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId: KEY_ID, privateKeyPem: keyPair.privateKey } },
        buildGitLabPersonalAccessTokenAad({
          credentialId: primaryCredential.id,
          integrationId: initial.integration.id,
          providerBaseUrl: 'https://gitlab.com',
          owner: { type: 'user', id: user.id },
          authorizedByUserId: user.id,
          credentialVersion: 2,
        })
      )
    ).toBe(replacementToken);
    expect(projectCredential).toBeDefined();
    expect(updatedIntegration.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '99': legacyProjectToken },
      })
    );
    expect(updatedIntegration.metadata).not.toHaveProperty('access_token');
    expect(oauthCredentials).toHaveLength(0);
  });

  it('drops project credentials when a PAT reconnect changes GitLab instance', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, initial.integration.id));
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));

    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: {
        providerCredentialId: '999',
        expiresOn: '2027-07-13',
      },
    });

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, initial.integration.id));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '99',
      999,
      'https://gitlab.com',
      expect.any(AbortSignal)
    );
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toEqual(
      expect.objectContaining({
        id: initialCredential.id,
        provider_resource_id: null,
        provider_base_url: 'https://self.gitlab.example',
        credential_version: 2,
      })
    );
    expect(updatedIntegration.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 'https://self.gitlab.example',
      })
    );
    expect(updatedIntegration.metadata).not.toHaveProperty('access_token');
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('refuses an instance change while a stored project token stays unsettled', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
    });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(99, 403, 'x')
    );

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('projects: 99');
    expect(refusalMessage).toContain('GitLab refused the connected credential');
    expect(refusalMessage).toContain(
      'Disconnect the integration, then reconnect the current instance with a credential that can revoke them.'
    );

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '99': expect.objectContaining({ token_id: 999 }) },
      })
    );
    const [projectCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '99')
        )
      );
    expect(projectCredential).toBeDefined();
  });

  it('refuses an instance change when no stored credential can be resolved', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    mockFetchGitLabCredential.mockResolvedValue({ status: 'not_connected' });

    const noCredentialRefusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(noCredentialRefusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const noCredentialMessage =
      noCredentialRefusal instanceof Error ? noCredentialRefusal.message : '';
    expect(noCredentialMessage).toContain('projects: 99');
    expect(noCredentialMessage).toContain('no stored credential can revoke them');
    expect(noCredentialMessage).toContain(
      'Disconnect the integration, then reconnect the current instance with a credential that can revoke them.'
    );

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '99': expect.objectContaining({ token_id: 999 }) },
      })
    );
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(1);
  });

  it('reports a transient credential outage as retryable', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
    });
    mockFetchGitLabCredential.mockResolvedValue({ status: 'temporarily_unavailable' });

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('projects: 99');
    expect(refusalMessage).toContain('the stored credential could not be reached');
    expect(refusalMessage).toContain('Try again in a moment.');
    expect(refusalMessage).not.toContain('Disconnect the integration');

    expect(mockFetchGitLabCredential).toHaveBeenCalledTimes(2);
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: { '99': expect.objectContaining({ token_id: 999 }) },
      })
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '99')
          )
        )
    ).resolves.toHaveLength(1);
  });

  it('allows an instance change when a transient credential outage clears on a repeat', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
    });
    mockFetchGitLabCredential
      .mockResolvedValueOnce({ status: 'temporarily_unavailable' })
      .mockResolvedValueOnce({
        status: 'available',
        token: 'glpat-primary-token',
        instanceUrl: 'https://gitlab.com',
        glabIsOAuth2: false,
      });

    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    );

    expect(connected.success).toBe(true);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '99',
      999,
      'https://gitlab.com',
      expect.any(AbortSignal)
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '99')
          )
        )
    ).resolves.toHaveLength(0);
  });

  it('lists each blocked project under its own cause', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
            '77': {
              token_id: 777,
              token: 'glpat-fixture05',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values([
      {
        platform_integration_id: initial.integration.id,
        token_encrypted: 'encrypted-project-token',
        provider_credential_type: 'project_access_token',
        provider_resource_id: '99',
        provider_base_url: 'https://gitlab.com',
        provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
      },
      {
        platform_integration_id: initial.integration.id,
        token_encrypted: 'encrypted-second-project-token',
        provider_credential_type: 'project_access_token',
        provider_resource_id: '77',
        provider_base_url: 'https://gitlab.com',
        provider_metadata: { providerCredentialId: '777', expiresOn: '2027-07-13' },
      },
    ]);
    mockRevokeProjectAccessToken.mockImplementation(async (_token, projectId) => {
      if (String(projectId) === '99') {
        throw new GitLabProjectAccessTokenPermissionError(99, 403, 'x');
      }
      throw new GitLabProjectAccessTokenRevocationError(77, 503, 'GitLab responded with HTTP 503.');
    });

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    const [rejectedClause, unconfirmedClause] = refusalMessage.split(
      'Other project tokens are also blocked because'
    );
    expect(rejectedClause).toContain('projects: 99');
    expect(rejectedClause).toContain('GitLab refused the connected credential while revoking them');
    expect(rejectedClause).toContain(
      'Disconnect the integration, then reconnect the current instance with a credential that can revoke them.'
    );
    expect(unconfirmedClause).toContain('projects: 77');
    expect(unconfirmedClause).toContain('a revocation could not be confirmed');
    expect(unconfirmedClause).toContain('Try again in a moment.');
    expect(unconfirmedClause).not.toContain('99');

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 'https://gitlab.com',
        project_tokens: {
          '99': expect.objectContaining({ token_id: 999 }),
          '77': expect.objectContaining({ token_id: 777 }),
        },
      })
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
            isNotNull(platform_access_token_credentials.provider_resource_id)
          )
        )
    ).resolves.toHaveLength(2);
  });

  it('refuses an instance change when the stored instance address is unusable', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          gitlab_instance_url: 42,
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
    });

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('projects: 99');
    expect(refusalMessage).toContain('stored GitLab instance address could not be used');
    expect(refusalMessage).toContain(
      'Ask Kilo support to repair the stored integration record, then reconnect.'
    );
    expect(refusalMessage).not.toContain('Reconnect the current instance');
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({
        gitlab_instance_url: 42,
        project_tokens: { '99': expect.objectContaining({ token_id: 999 }) },
      })
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '99')
          )
        )
    ).resolves.toHaveLength(1);
  });

  it('refuses a plain reconnect to the same instance when the stored address is unusable', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          gitlab_instance_url: 42,
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-project-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '99',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '999', expiresOn: '2027-07-13' },
    });

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://gitlab.com',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('projects: 99');
    expect(refusalMessage).toContain('stored GitLab instance address could not be used');
    expect(refusalMessage).toContain(
      'Ask Kilo support to repair the stored integration record, then reconnect.'
    );
    expect(refusalMessage).not.toContain('Reconnect the current instance');
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
  });

  it('refuses an instance change when a project token appears after the settlement', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [initialIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(initialIntegration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    mockRevokeProjectAccessToken.mockImplementationOnce(async () => {
      await db.insert(platform_access_token_credentials).values({
        platform_integration_id: initial.integration.id,
        token_encrypted: 'encrypted-late-project-token',
        provider_credential_type: 'project_access_token',
        provider_resource_id: '77',
        provider_base_url: 'https://gitlab.com',
        provider_metadata: { providerCredentialId: '1234', expiresOn: '2027-07-13' },
      });
    });

    const inTransactionRefusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-fixture03',
      'https://self.gitlab.example/',
      user.id
    ).catch((error: unknown) => error);

    expect(inTransactionRefusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const inTransactionMessage =
      inTransactionRefusal instanceof Error ? inTransactionRefusal.message : '';
    expect(inTransactionMessage).toContain('projects: 77');
    expect(inTransactionMessage).toContain('a revocation could not be attempted');
    expect(inTransactionMessage).toContain('Try again in a moment.');

    const [unchanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    expect(unchanged.metadata).toEqual(
      expect.objectContaining({ gitlab_instance_url: 'https://gitlab.com' })
    );
    const [lateProjectCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '77')
        )
      );
    expect(lateProjectCredential).toBeDefined();
  });

  it('lists only project ids that a stored credential row names', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: connected.integration.id,
      token_encrypted: 'encrypted-malformed-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: 'not-a-project',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '1234', expiresOn: '2027-07-13' },
    });

    await expect(
      listProjectIdsWithStoredTokens({
        id: connected.integration.id,
        metadata: integration.metadata,
      })
    ).resolves.toEqual(['42']);
  });

  it('allows an instance change when only a malformed credential row is stored', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: initial.integration.id,
      token_encrypted: 'encrypted-malformed-token',
      provider_credential_type: 'project_access_token',
      provider_resource_id: 'not-a-project',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: { providerCredentialId: '1234', expiresOn: '2027-07-13' },
    });

    await expect(
      connectWithPAT(
        { type: 'user', id: user.id },
        'glpat-fixture03',
        'https://gitlab.example.com',
        user.id
      )
    ).resolves.toMatchObject({ success: true });

    const projectCredentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, initial.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      );
    expect(projectCredentials).toHaveLength(0);
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
  });

  it('stores a newly created project token only in its exact encrypted row', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    const token = await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(token).toBe('glpat-fixture00');
    expect(credential).toEqual(
      expect.objectContaining({
        platform_integration_id: connected.integration.id,
        provider_credential_type: 'project_access_token',
        provider_resource_id: '42',
        provider_base_url: 'https://gitlab.com',
        authorized_by_user_id: null,
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: '2027-07-13',
          authorizedAccountId: '123',
        },
        provider_scopes: ['api', 'self_rotate'],
        credential_version: 1,
      })
    );
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId: KEY_ID, privateKeyPem: keyPair.privateKey } },
        buildGitLabProjectAccessTokenAad({
          credentialId: credential.id,
          integrationId: connected.integration.id,
          providerBaseUrl: 'https://gitlab.com',
          owner: { type: 'user', id: user.id },
          providerResourceId: '42',
          credentialVersion: 1,
        })
      )
    ).toBe('glpat-fixture00');
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('rotates a project token in its stable encrypted row with a version bump', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture01',
      expires_at: '2026-07-14',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    let [integrationWithProject] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const scrubbedMetadata = {
      ...(integrationWithProject.metadata as Record<string, unknown>),
    };
    delete scrubbedMetadata.project_tokens;
    scrubbedMetadata.uts_forge_grant = {
      grant_id: randomUUID(),
      subject_user_id: user.id,
      organization_id: null,
      provider_account_id: '123',
      config_id: randomUUID(),
      config_revision: 1,
      projects: {
        '42': {
          credential_id: initialCredential.id,
          credential_version: 1,
          token_digest: createHash('sha256').update('glpat-fixture01').digest('hex'),
        },
      },
    };
    await db
      .update(platform_integrations)
      .set({ metadata: scrubbedMetadata })
      .where(eq(platform_integrations.id, connected.integration.id));
    [integrationWithProject] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    const token = await getOrCreateProjectAccessToken(integrationWithProject, 42, {
      userId: user.id,
    });

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(token).toBe('glpat-fixture04');
    expect(credential).toEqual(
      expect.objectContaining({
        id: initialCredential.id,
        credential_version: 2,
        provider_metadata: {
          providerCredentialId: '778',
          expiresOn: '2027-07-13',
          authorizedAccountId: '123',
        },
      })
    );
    expect(
      decryptKeyedEnvelope(
        credential.token_encrypted,
        GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { active: { keyId: KEY_ID, privateKeyPem: keyPair.privateKey } },
        buildGitLabProjectAccessTokenAad({
          credentialId: credential.id,
          integrationId: connected.integration.id,
          providerBaseUrl: 'https://gitlab.com',
          owner: { type: 'user', id: user.id },
          providerResourceId: '42',
          credentialVersion: 2,
        })
      )
    ).toBe('glpat-fixture04');
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
    // The grant binding moves with the rotation in the same transaction, or the broker would
    // keep refusing the new credential version and digest.
    expect(
      (updatedIntegration.metadata as Record<string, Record<string, unknown>>).uts_forge_grant
    ).toEqual(
      expect.objectContaining({
        projects: {
          '42': {
            credential_id: credential.id,
            credential_version: 2,
            token_digest: createHash('sha256').update('glpat-fixture04').digest('hex'),
          },
        },
      })
    );
  });

  it('deletes only the invalid project credential before replacement', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 888,
      name: 'Kilo Code Review Bot',
      token: 'glpat-other-project-token',
      expires_at: '2027-07-13',
      scopes: ['api'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 43, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidateProjectAccessToken.mockResolvedValueOnce({
      status: 'invalid',
      reason: 'unauthorized',
      httpStatus: 401,
    });
    mockCreateProjectAccessToken.mockRejectedValueOnce(new Error('replacement failed'));

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toThrow('replacement failed');

    const projectCredentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
      );
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(projectCredentials.map(credential => credential.provider_resource_id)).toEqual(['43']);
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it.each([
    { status: 'invalid', reason: 'unauthorized', httpStatus: 401 },
    { status: 'invalid', reason: 'forbidden', httpStatus: 403 },
  ] as const)('replaces a denied project credential after a bounded probe', async validation => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidateProjectAccessToken
      .mockResolvedValueOnce({ status: 'unverified', reason: 'transport' })
      .mockResolvedValueOnce(validation);
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 888,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture04',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture04'
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
      );
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toEqual(
      expect.objectContaining({
        provider_resource_id: '42',
        provider_metadata: expect.objectContaining({ providerCredentialId: '888' }),
      })
    );
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it.each([
    { status: 'unverified', reason: 'http-error', httpStatus: 500 },
    { status: 'unverified', reason: 'transport' },
  ] as const)('reuses the stored project credential after a bounded probe', async validation => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    mockValidateProjectAccessToken.mockClear();
    mockValidateProjectAccessToken.mockResolvedValue(validation);

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));

    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credentials).toEqual([
      expect.objectContaining({
        id: initialCredential.id,
        credential_version: initialCredential.credential_version,
      }),
    ]);
  });

  it('reuses the stored project credential when a retried probe succeeds', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidateProjectAccessToken.mockClear();
    mockValidateProjectAccessToken
      .mockResolvedValueOnce({ status: 'unverified', reason: 'transport' })
      .mockResolvedValueOnce({ status: 'valid' });

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );

    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a probe whose answer is a stored configuration problem', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidateProjectAccessToken.mockClear();
    mockValidateProjectAccessToken.mockResolvedValue({
      status: 'unverified',
      reason: 'instance-url',
    });

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
  });

  it('removes the exact encrypted project credential after explicit revocation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const scrubbedMetadata = { ...(integration.metadata as Record<string, unknown>) };
    delete scrubbedMetadata.project_tokens;
    await db
      .update(platform_integrations)
      .set({ metadata: scrubbedMetadata })
      .where(eq(platform_integrations.id, connected.integration.id));
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    await removeStoredProjectAccessToken(integration, 42, { userToken: 'glpat-primary-token' });

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(credentials).toHaveLength(1);
    expect(credentials[0].provider_resource_id).toBeNull();
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('keeps the stored project credential when GitLab does not settle the revocation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 991,
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(
        42,
        503,
        'GitLab revoke Project Access Token failed: 503 - Service Unavailable'
      )
    );

    await removeStoredProjectAccessToken(integration, 42, { userToken: 'glpat-primary-token' });

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credential).toEqual(
      expect.objectContaining({ provider_resource_id: '42', credential_version: 1 })
    );
    expect(updatedIntegration.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '42': expect.objectContaining({ token_id: 991 }) },
      })
    );
  });

  it('keeps the stored project credential when GitLab rejects the acting credential', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabAuthenticationError(
        42,
        401,
        'GitLab rejected the credential while revoking a Project Access Token'
      )
    );

    await removeStoredProjectAccessToken(integration, 42, { userToken: 'glpat-primary-token' });

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credential).toEqual(expect.objectContaining({ provider_resource_id: '42' }));
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('keeps the stored project credential when the revocation request fails in transport', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(new TypeError('fetch failed'));

    await removeStoredProjectAccessToken(integration, 42, { userToken: 'glpat-primary-token' });

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credential).toEqual(expect.objectContaining({ provider_resource_id: '42' }));
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('does not delete a project credential rotated during explicit revocation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockRevokeProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_access_token_credentials)
        .set({ credential_version: 2 })
        .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    });

    await expect(
      removeStoredProjectAccessToken(integration, 42, { userToken: 'glpat-primary-token' })
    ).rejects.toThrow('GitLab project access token was replaced concurrently');

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(credential.credential_version).toBe(2);
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('does not invalidate a project credential rotated during validation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_access_token_credentials)
        .set({ credential_version: 2 })
        .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
      return { status: 'invalid', reason: 'unauthorized', httpStatus: 401 };
    });

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toThrow('GitLab project access token was replaced concurrently');

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(credential.credential_version).toBe(2);
    expect(updatedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('revokes the minted token and keeps the credential a concurrent writer stored during creation', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      await db.insert(platform_access_token_credentials).values({
        platform_integration_id: integration.id,
        token_encrypted: 'encrypted.concurrent-token',
        provider_credential_type: 'project_access_token',
        provider_resource_id: '42',
        provider_base_url: 'https://gitlab.com',
        provider_metadata: {
          providerCredentialId: '999',
          expiresOn: '2027-07-13',
          authorizedAccountId: '123',
        },
        provider_scopes: ['api', 'self_rotate'],
        credential_version: 1,
      });
      return {
        id: 777,
        name: 'Kilo Code Review Bot',
        token: 'glpat-orphaned-token',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toThrow('GitLab project access token was replaced concurrently');

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      777,
      'https://gitlab.com'
    );
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    expect(credentials).toEqual([
      expect.objectContaining({
        token_encrypted: 'encrypted.concurrent-token',
        credential_version: 1,
      }),
    ]);
  });

  it('requires a connected account before serving a project credential', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db
      .update(platform_integrations)
      .set({ platform_account_id: null, platform_installation_id: null })
      .where(eq(platform_integrations.id, connected.integration.id));
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('reuses a project credential recorded for the connected GitLab account', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    mockRevokeProjectAccessToken.mockClear();

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credential).toEqual(
      expect.objectContaining({
        id: initialCredential.id,
        credential_version: initialCredential.credential_version,
        provider_metadata: expect.objectContaining({ authorizedAccountId: '123' }),
      })
    );
  });

  it('replaces a project credential that records no account', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db.insert(platform_access_token_credentials).values({
      platform_integration_id: connected.integration.id,
      token_encrypted: 'legacy-project-token-envelope',
      provider_credential_type: 'project_access_token',
      provider_resource_id: '42',
      provider_base_url: 'https://gitlab.com',
      provider_metadata: {
        providerCredentialId: '555',
        expiresOn: '2027-07-13',
      },
      provider_scopes: ['api'],
    });
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 888,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture01',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture01'
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      555,
      'https://gitlab.com'
    );
    expect(credentials).toEqual([
      expect.objectContaining({
        provider_resource_id: '42',
        credential_version: 1,
        provider_metadata: {
          providerCredentialId: '888',
          expiresOn: '2027-07-13',
          authorizedAccountId: '123',
        },
      }),
    ]);
  });

  it('binds project credentials to the connected account on a PAT connect', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token_id: 777,
              token: 'glpat-project-token',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidatePersonalAccessToken.mockResolvedValueOnce({
      ...validationResult,
      user: { ...validationResult.user, id: 456, username: 'other-gitlab-user' },
    });

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-replacement-token',
      'https://gitlab.com',
      user.id
    );

    const projectCredentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
      );
    const [updatedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-replacement-token',
      '42',
      777,
      'https://gitlab.com',
      undefined
    );
    expect(projectCredentials).toHaveLength(0);
    expect(updatedIntegration.platform_account_id).toBe('456');
    expect(updatedIntegration.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
    expect(mockResetCodeReviewConfigForOwner).toHaveBeenCalledWith(
      { type: 'user', id: user.id },
      'gitlab'
    );
  });

  it('settles a removal with the caller-supplied credential snapshot instead of reading again', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));

    const selectSpy = jest.spyOn(db, 'select');
    await expect(
      removeStoredProjectAccessToken(integration, 42, {
        userToken: 'glpat-primary-token',
        storedCredential: {
          credentialId: stored.id,
          credentialVersion: stored.credential_version,
          tokenId: 888,
          expiresAt: '2027-07-13',
          authorizedAccountId: '123',
          unusable: false,
        },
      })
    ).resolves.toEqual({ outcome: 'removed' });
    expect(selectSpy.mock.calls.filter(call => (call as unknown[]).length === 0)).toHaveLength(0);
    selectSpy.mockRestore();

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      888,
      'https://gitlab.com',
      undefined
    );
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    expect(credentials).toHaveLength(0);
  });

  it('does not read the stored credential again when a caller supplies a null snapshot', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: { '42': { token_id: 999 } },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [legacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    const selectSpy = jest.spyOn(db, 'select');
    await expect(
      removeStoredProjectAccessToken(legacy, 42, {
        userToken: 'glpat-primary-token',
        storedCredential: null,
      })
    ).resolves.toEqual({ outcome: 'removed' });
    expect(selectSpy.mock.calls.filter(call => (call as unknown[]).length === 0)).toHaveLength(0);
    selectSpy.mockRestore();

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      999,
      'https://gitlab.com',
      undefined
    );
  });

  it('reads each stored credential once during account replacement', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    const selectSpy = jest.spyOn(db, 'select');
    await expect(
      retireProjectCredentialsForReplacedAccount({
        integration,
        userToken: 'glpat-replacement-token',
        currentAccountId: '456',
      })
    ).resolves.toEqual({ retired: 1, retained: 0 });
    expect(selectSpy.mock.calls.filter(call => (call as unknown[]).length === 0)).toHaveLength(1);
    selectSpy.mockRestore();

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-replacement-token',
      '42',
      777,
      'https://gitlab.com',
      undefined
    );
  });

  it('reuses a null credential snapshot during account replacement for a legacy-only project', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: { '42': { token_id: 999 } },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [legacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    const selectSpy = jest.spyOn(db, 'select');
    await expect(
      retireProjectCredentialsForReplacedAccount({
        integration: legacy,
        userToken: 'glpat-replacement-token',
        currentAccountId: '123',
      })
    ).resolves.toEqual({ retired: 1, retained: 0 });
    expect(selectSpy.mock.calls.filter(call => (call as unknown[]).length === 0)).toHaveLength(1);
    selectSpy.mockRestore();

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-replacement-token',
      '42',
      999,
      'https://gitlab.com',
      undefined
    );
  });

  it('retains an unreadable stored credential during account replacement without a provider call or write', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_access_token_credentials)
      .set({ provider_metadata: {} })
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    const legacyMetadata = {
      ...(integration.metadata as Record<string, unknown>),
      project_tokens: { '42': { token_id: 999 } },
    };
    await db
      .update(platform_integrations)
      .set({ metadata: legacyMetadata })
      .where(eq(platform_integrations.id, integration.id));
    const [updated] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      retireProjectCredentialsForReplacedAccount({
        integration: updated,
        userToken: 'glpat-second-token',
        currentAccountId: '456',
      })
    ).resolves.toEqual({ retired: 0, retained: 1 });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const [retainedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(retainedIntegration.metadata).toEqual(legacyMetadata);
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    expect(credentials).toHaveLength(1);
  });

  it('marks the stored project credential unusable', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to revoke Project Access Token for project 42.'
      )
    );
    mockValidatePersonalAccessToken.mockResolvedValueOnce({
      ...validationResult,
      user: { ...validationResult.user, id: 456, username: 'other-gitlab-user' },
    });

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-replacement-token',
      'https://gitlab.com',
      user.id
    );

    const [retained] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));
    expect(retained).toEqual(
      expect.objectContaining({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: '2027-07-13',
          authorizedAccountId: '123',
          unusableReason: 'account-changed',
        },
      })
    );

    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 889,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture01',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 456,
    });

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture01'
    );

    const [replaced] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.provider_resource_id, '42'));

    expect(mockValidateProjectAccessToken).not.toHaveBeenCalled();
    expect(replaced).toEqual(
      expect.objectContaining({
        provider_resource_id: '42',
        provider_metadata: {
          providerCredentialId: '889',
          expiresOn: '2027-07-13',
          authorizedAccountId: '456',
        },
      })
    );
  });

  it('revokes each project token at GitLab and drops its stored handles on disconnect', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const configuredWebhooks = {
      '42': { hook_id: 77, created_at: '2026-07-13T00:00:00.000Z' },
    };
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          configured_webhooks: configuredWebhooks,
        },
      })
      .where(eq(platform_integrations.id, integration.id));

    await disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id);

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [disconnectedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      777,
      'https://gitlab.com',
      expect.any(AbortSignal)
    );
    expect(credentials).toEqual([]);
    expect(disconnectedIntegration.integration_status).toBe('suspended');
    expect(disconnectedIntegration.metadata).not.toHaveProperty('access_token');
    expect(disconnectedIntegration.metadata).toEqual(
      expect.objectContaining({
        webhook_secret: expect.any(String),
        configured_webhooks: configuredWebhooks,
      })
    );
  });

  it('fences unattended work grants on disconnect without affecting other integrations', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const otherConnected = await connectWithPAT(
      { type: 'user', id: otherUser.id },
      'glpat-other-token',
      'https://gitlab.com',
      otherUser.id
    );
    const root = `review-installation:${connected.integration.id}`;
    const otherRoot = `review-installation:${otherConnected.integration.id}`;
    const grant = randomUUID();
    const otherGrant = randomUUID();
    const [config] = await db
      .insert(agent_configs)
      .values({
        agent_type: 'code_review',
        platform: 'gitlab',
        owned_by_user_id: user.id,
        created_by: user.id,
        runtime_state: {
          uts_work_grants: { [root]: grant },
          uts_work_grant_integrations: { [root]: connected.integration.id },
        },
      })
      .returning();
    const [otherConfig] = await db
      .insert(agent_configs)
      .values({
        agent_type: 'code_review',
        platform: 'gitlab',
        owned_by_user_id: otherUser.id,
        created_by: otherUser.id,
        runtime_state: {
          uts_work_grants: { [otherRoot]: otherGrant },
          uts_work_grant_integrations: { [otherRoot]: otherConnected.integration.id },
        },
      })
      .returning();

    try {
      await disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id);

      const [fenced] = await db
        .select({ state: agent_configs.runtime_state })
        .from(agent_configs)
        .where(eq(agent_configs.id, config.id));
      expect(fenced?.state?.uts_work_grants).toEqual({});
      expect(fenced?.state?.uts_work_grant_integrations).toEqual({});
      const retirements = await db
        .select()
        .from(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, grant));
      expect(retirements).toEqual([expect.objectContaining({ grant_id: grant, target: root })]);

      const [stillActive] = await db
        .select({ state: agent_configs.runtime_state })
        .from(agent_configs)
        .where(eq(agent_configs.id, otherConfig.id));
      expect(stillActive?.state?.uts_work_grants).toEqual({ [otherRoot]: otherGrant });
      expect(
        await db
          .select()
          .from(work_grant_root_retirements)
          .where(eq(work_grant_root_retirements.grant_id, otherGrant))
      ).toEqual([]);

      const reconnected = await connectWithPAT(
        { type: 'user', id: user.id },
        'glpat-reconnect-token',
        'https://gitlab.com',
        user.id
      );
      expect(reconnected.integration.id).toBe(connected.integration.id);
      const [afterReconnect] = await db
        .select({ state: agent_configs.runtime_state })
        .from(agent_configs)
        .where(eq(agent_configs.id, config.id));
      expect(afterReconnect?.state?.uts_work_grants).toEqual({});
    } finally {
      await db
        .delete(work_grant_root_retirements)
        .where(eq(work_grant_root_retirements.grant_id, grant));
      await db.delete(agent_configs).where(eq(agent_configs.id, config.id));
      await db.delete(agent_configs).where(eq(agent_configs.id, otherConfig.id));
    }
  });

  it('keeps a project token whose revocation GitLab refuses', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValue(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to revoke Project Access Token for project 42.'
      )
    );

    await expect(
      disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id)
    ).resolves.toEqual({ success: true });

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [disconnectedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toEqual(
      expect.objectContaining({
        provider_resource_id: '42',
        provider_credential_type: 'project_access_token',
      })
    );
    expect(disconnectedIntegration.integration_status).toBe('suspended');
    expect(disconnectedIntegration.metadata).not.toHaveProperty(['project_tokens', '42']);
  });

  it('settles a project token when GitLab refuses once and accepts the next attempt', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );

    await expect(
      disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id)
    ).resolves.toEqual({ success: true });

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [disconnectedIntegration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(credentials).toEqual([]);
    expect(disconnectedIntegration.metadata).not.toHaveProperty('project_tokens');
  });

  it('counts a project whose stored handles another attempt settled as settled', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .delete(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        );
      throw new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.');
    });

    await expect(settleStoredProjectTokens(integration, 'glpat-primary-token')).resolves.toEqual({
      revoked: 0,
      scrubbed: 1,
      retained: 0,
      unattempted: 0,
      blocking: [],
    });

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      );
    expect(credentials).toEqual([]);
  });

  it('keeps a project token whose revocation fails twice with a server error', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValue(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );

    await expect(
      disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id)
    ).resolves.toEqual({ success: true });

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(credentials).toHaveLength(1);
    expect(credentials[0].provider_resource_id).toBe('42');
  });

  it('leaves project tokens unattempted when the settlement budget is already spent', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const controller = new AbortController();
    controller.abort();

    await expect(
      settleStoredProjectTokens(integration, 'glpat-primary-token', {
        signal: controller.signal,
      })
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 1,
      unattempted: 1,
      blocking: [{ projectId: '42', reason: 'not_attempted' }],
    });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      );
    expect(credentials).toHaveLength(1);
  });

  it('skips the second attempt when the settlement budget is spent during the first', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const controller = new AbortController();
    mockRevokeProjectAccessToken.mockImplementation(async () => {
      controller.abort();
      throw new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.');
    });

    await expect(
      settleStoredProjectTokens(integration, 'glpat-primary-token', {
        signal: controller.signal,
      })
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 1,
      unattempted: 0,
      blocking: [{ projectId: '42', reason: 'provider_unconfirmed' }],
    });

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      );
    expect(credentials).toHaveLength(1);
  });

  it('keeps a project token whose stored credential cannot be parsed and names the permanent cause', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_access_token_credentials)
      .set({ provider_metadata: { expiresOn: '2027-07-13' } })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );

    await expect(settleStoredProjectTokens(integration, 'glpat-primary-token')).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 1,
      unattempted: 0,
      blocking: [{ projectId: '42', reason: 'stored_credential_unreadable' }],
    });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.example.com',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('a stored project credential could not be read');
    expect(refusalMessage).toContain(
      'Ask Kilo support to repair the stored integration record, then reconnect.'
    );
    expect(refusalMessage).not.toContain('Try again in a moment');
  });

  it('reports a transient credential reload failure as retryable instead of unreadable', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );

    const originalSelect = db.select.bind(db) as (...args: unknown[]) => unknown;
    let settlementSelects = 0;
    const selectImpl = (...args: unknown[]) => {
      settlementSelects += 1;
      if (settlementSelects === 2 || settlementSelects === 3) {
        throw new Error('connection terminated unexpectedly');
      }
      return originalSelect(...args);
    };
    const selectSpy = jest
      .spyOn(db, 'select')
      .mockImplementation(selectImpl as unknown as typeof db.select);
    try {
      await expect(settleStoredProjectTokens(integration, 'glpat-primary-token')).resolves.toEqual({
        revoked: 0,
        scrubbed: 0,
        retained: 1,
        unattempted: 0,
        blocking: [{ projectId: '42', reason: 'provider_unconfirmed' }],
      });
    } finally {
      selectSpy.mockRestore();
    }

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
  });

  it('reports an unreadable stored credential row without a resolved credential as the permanent cause', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_access_token_credentials)
      .set({ provider_metadata: { expiresOn: '2027-07-13' } })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockFetchGitLabCredential.mockResolvedValueOnce({ status: 'not_connected' });

    await expect(
      settleStoredProjectTokens(integration, undefined, {
        missingCredentialReason: 'credential_unresolved',
      })
    ).resolves.toEqual({
      revoked: 0,
      scrubbed: 0,
      retained: 1,
      unattempted: 1,
      blocking: [{ projectId: '42', reason: 'stored_credential_unreadable' }],
    });

    const refusal = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.example.com',
      user.id
    ).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('a stored project credential could not be read');
    expect(refusalMessage).toContain(
      'Ask Kilo support to repair the stored integration record, then reconnect.'
    );
    expect(refusalMessage).not.toContain('no stored credential can revoke them');
  });

  it('reports only an unreadable stored credential as a permanent settlement failure', () => {
    expect(describeSettlementFailure(new Error('connection terminated unexpectedly'))).toEqual({
      retryable: true,
      reason: 'provider_unconfirmed',
    });
    expect(describeSettlementFailure(new TypeError('fetch failed'))).toEqual({
      retryable: true,
      reason: 'provider_unconfirmed',
    });
    expect(
      describeSettlementFailure(
        new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'GitLab project credential must be recreated',
        })
      )
    ).toEqual({
      retryable: false,
      reason: 'stored_credential_unreadable',
    });
    expect(
      describeSettlementFailure(new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'x' }))
    ).toEqual({ retryable: true, reason: 'provider_unconfirmed' });
    expect(
      classifyCredentialResolutionFailure(
        new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'x' })
      )
    ).toBe('credential_unresolved');
    expect(classifyCredentialResolutionFailure(new TypeError('fetch failed'))).toBe(
      'credential_unresolved'
    );
    expect(
      classifyCredentialResolutionFailure(new TRPCError({ code: 'NOT_FOUND', message: 'x' }))
    ).toBe('no_credential');
  });

  it('drops a legacy entry that names no revocable id on disconnect', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '42': {
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));

    await expect(
      disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id)
    ).resolves.toEqual({ success: true });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const [disconnected] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(disconnected.integration_status).toBe('suspended');
    expect(disconnected.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
  });

  it('keeps project tokens when the connected credential cannot be resolved', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockFetchGitLabCredential.mockResolvedValueOnce({ status: 'not_connected' });

    await expect(
      disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id)
    ).resolves.toEqual({ success: true });

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(credentials).toHaveLength(1);
    expect(credentials[0].provider_resource_id).toBe('42');
  });

  it('runs the credential-free entry cleanup when no credential is available', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '43': {
              token: 'glpat-fixture02',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'Kilo Code Review Bot',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, integration.id));
    const [withLegacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    mockFetchGitLabCredential.mockClear();

    await expect(settleStoredProjectTokens(withLegacy, undefined)).resolves.toEqual({
      revoked: 0,
      scrubbed: 1,
      retained: 1,
      unattempted: 1,
      blocking: [{ projectId: '42', reason: 'no_credential' }],
    });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
    const [updated] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integration.id));
    expect(updated.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_credential_type, 'project_access_token')
        )
      );
    expect(credentials).toHaveLength(1);
  });

  it('settles the project token a disconnect kept when the integration is reconnected', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to revoke Project Access Token for project 42.'
      )
    );

    await disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id);

    const keptBeforeReconnect = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    expect(keptBeforeReconnect).toHaveLength(1);

    mockRevokeProjectAccessToken.mockClear();
    const statusWhileSettling: Array<string | null> = [];
    mockRevokeProjectAccessToken.mockImplementation(async () => {
      const [row] = await db
        .select({ status: platform_integrations.integration_status })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, connected.integration.id));
      statusWhileSettling.push(row.status);
    });

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-reconnect-token',
      'https://gitlab.com',
      user.id
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [reconnected] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-reconnect-token',
      '42',
      777,
      'https://gitlab.com',
      expect.any(AbortSignal)
    );
    expect(statusWhileSettling).toEqual(['suspended']);
    expect(credentials).toEqual([
      expect.objectContaining({
        provider_credential_type: 'personal_access_token',
        provider_resource_id: null,
      }),
    ]);
    expect(reconnected.integration_status).toBe('active');
    expect(reconnected.metadata).not.toHaveProperty('project_tokens');
  });

  it('keeps a project token a reconnect cannot settle and still connects', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValue(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to revoke Project Access Token for project 42.'
      )
    );

    await disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id);
    mockRevokeProjectAccessToken.mockClear();

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-reconnect-token',
      'https://gitlab.com',
      user.id
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [reconnected] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(result.success).toBe(true);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider_resource_id: '42',
          provider_credential_type: 'project_access_token',
        }),
      ])
    );
    expect(credentials).toHaveLength(2);
    expect(reconnected.integration_status).toBe('active');
  });

  it('settles kept project tokens against the previous instance before a reconnect changes it', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to revoke Project Access Token for project 42.'
      )
    );

    await disconnectGitLabIntegration({ type: 'user', id: user.id }, user.id);
    mockRevokeProjectAccessToken.mockClear();

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-reconnect-token',
      'https://selfhosted.test',
      user.id
    );

    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        eq(platform_access_token_credentials.platform_integration_id, connected.integration.id)
      );
    const [reconnected] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      777,
      'https://gitlab.com',
      expect.any(AbortSignal)
    );
    expect(credentials).toHaveLength(1);
    expect(credentials[0].provider_credential_type).toBe('personal_access_token');
    expect(reconnected.metadata).toEqual(
      expect.objectContaining({ gitlab_instance_url: 'https://selfhosted.test' })
    );
    expect(reconnected.metadata).not.toHaveProperty('project_tokens');
  });

  it('resolves the disconnect credential as the acting organization member', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('GitLab disconnect org', user.id, 0);
    const connected = await connectWithPAT(
      { type: 'org', id: organization.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, {
      userId: user.id,
      organizationId: organization.id,
    });
    mockFetchGitLabCredential.mockClear();

    await disconnectGitLabIntegration({ type: 'org', id: organization.id }, user.id);

    expect(mockFetchGitLabCredential).toHaveBeenCalledWith(
      { userId: user.id, organizationId: organization.id },
      { credential: 'integration', integrationId: integration.id }
    );
  });

  it('keeps a new connection when the repository list cannot be loaded', async () => {
    const user = await insertTestUser();
    mockFetchGitLabProjects.mockRejectedValueOnce(new Error('GitLab projects fetch failed: 500'));

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );

    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, result.integration.id));
    const credentials = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, integration.id));

    expect(result.success).toBe(true);
    expect(result.integration.id).toBe(integration.id);
    expect(result.warnings).toEqual([
      'Connected, but the repository list could not be loaded. Refresh the project list from the GitLab integration page.',
    ]);
    expect(integration.integration_status).toBe('active');
    expect(integration.repositories).toBeNull();
    expect(integration.repositories_synced_at).toBeNull();
    expect(credentials).toHaveLength(1);
  });

  it('keeps an existing connection and its webhook secret when the repository list cannot be loaded', async () => {
    const user = await insertTestUser();
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [before] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    mockFetchGitLabProjects.mockRejectedValueOnce(new Error('GitLab projects fetch failed: 502'));

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-replacement-token',
      'https://gitlab.com',
      user.id
    );

    const [after] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));

    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([
      'Connected, but the repository list could not be loaded. Refresh the project list from the GitLab integration page.',
    ]);
    expect(after.integration_status).toBe('active');
    // The cache from the earlier successful sync survives the failed refresh.
    expect(after.repositories).toEqual(before.repositories);
    expect(after.repositories_synced_at).toEqual(before.repositories_synced_at);
    expect((after.metadata as Record<string, unknown>).webhook_secret).toBe(
      (before.metadata as Record<string, unknown>).webhook_secret
    );
  });

  it('restores credential health on reconnect even when repository sync fails', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user', id: user.id } as const;
    const initial = await connectWithPAT(
      owner,
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    await db
      .update(platform_integrations)
      .set({
        integration_status: 'suspended',
        auth_invalid_at: new Date().toISOString(),
        auth_invalid_reason: 'authorizing_user_deleted',
      })
      .where(eq(platform_integrations.id, initial.integration.id));
    await db
      .delete(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, initial.integration.id));
    mockFetchGitLabProjects.mockRejectedValueOnce(new Error('GitLab projects fetch failed: 502'));

    const result = await connectWithPAT(
      owner,
      'glpat-replacement-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.platform_integration_id, initial.integration.id));

    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([
      'Connected, but the repository list could not be loaded. Refresh the project list from the GitLab integration page.',
    ]);
    expect(integration.integration_status).toBe('active');
    expect(integration.auth_invalid_at).toBeNull();
    expect(integration.auth_invalid_reason).toBeNull();
    expect(credential.authorized_by_user_id).toBe(user.id);
  });

  it('clears the suspension markers and old workflow grant on a PAT reconnect', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user', id: user.id } as const;
    const initial = await connectWithPAT(
      owner,
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    await db
      .update(platform_integrations)
      .set({
        suspended_at: new Date().toISOString(),
        suspended_by: 'suspension-writer',
        metadata: sql`${platform_integrations.metadata} || '{"uts_forge_grant":{"grant_id":"238a9b15-98de-4725-8f31-ce816725e00f"}}'::jsonb`,
      })
      .where(eq(platform_integrations.id, initial.integration.id));

    const result = await connectWithPAT(
      owner,
      'glpat-replacement-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));

    expect(result.success).toBe(true);
    expect(integration.integration_status).toBe('active');
    expect(integration.suspended_at).toBeNull();
    expect(integration.suspended_by).toBeNull();
    expect(isPlatformIntegrationSuspended(integration)).toBe(false);
    expect(integration.metadata).toHaveProperty('uts_forge_grant', null);
    expect(readGitLabForgeGrantBinding(integration.metadata)).toBeNull();
  });

  it('discards the previous instance cache when the repository list cannot be loaded', async () => {
    const user = await insertTestUser();
    mockFetchGitLabProjects.mockResolvedValueOnce([
      { id: 123, name: 'repo', full_name: 'group/sub/repo', private: true },
    ]);
    const initial = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-initial-token',
      'https://gitlab.com',
      user.id
    );
    const [before] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));
    mockFetchGitLabProjects.mockRejectedValueOnce(new Error('GitLab projects fetch failed: 500'));

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-replacement-token',
      'https://gitlab.example.com',
      user.id
    );

    const [after] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, initial.integration.id));

    expect(before.repositories).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([
      'Connected, but the repository list could not be loaded. Refresh the project list from the GitLab integration page.',
    ]);
    expect(after.repositories).toBeNull();
    expect(after.repositories_synced_at).toBeNull();
  });

  it('reports a rejected project token creation as a reconnect error', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockRejectedValueOnce(
      new GitLabAuthenticationError(
        42,
        401,
        'GitLab rejected the credential while creating a Project Access Token for project 42 (HTTP 401). Reconnect the GitLab integration and try again.'
      )
    );

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message:
        'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
    });
  });

  it('reports a credential rejected by the create-path access-level check as a reconnect error', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const grantId = randomUUID();
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });
    mockFetchGitLabProjectAccessLevel.mockRejectedValueOnce(
      new GitLabAuthenticationError(
        42,
        401,
        'GitLab rejected the credential while reading the access level of project 42 (HTTP 401).'
      )
    );

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: user.id }, user.id)
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message:
        'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
    });

    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
    expect(
      await db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            isNotNull(platform_access_token_credentials.provider_resource_id)
          )
        )
    ).toEqual([]);
    const [after] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(readGitLabForgeGrantBinding(after?.metadata)).toBeNull();
  });

  it('keeps an access-level 403 during enrollment un-mapped', async () => {
    const user = await insertTestUser();
    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId: randomUUID() });
    const refusal = new GitLabAuthenticationError(
      42,
      403,
      'GitLab rejected the credential while reading the access level of project 42 (HTTP 403).'
    );
    mockFetchGitLabProjectAccessLevel.mockRejectedValueOnce(refusal);

    await expect(enrollSelectedGitLabProjects({ type: 'user', id: user.id }, user.id)).rejects.toBe(
      refusal
    );

    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('keeps an access-level 401 outside enrollment un-mapped', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const refusal = new GitLabAuthenticationError(
      42,
      401,
      'GitLab rejected the credential while reading the access level of project 42 (HTTP 401).'
    );
    mockFetchGitLabProjectAccessLevel.mockRejectedValueOnce(refusal);

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).rejects.toBe(
      refusal
    );

    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledTimes(1);
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('reports a refused project token role as a permission error', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        42,
        403,
        'Insufficient permissions to create Project Access Token for project 42. Requires Maintainer role or higher.'
      )
    );

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('You need Maintainer role or higher'),
    });
  });

  it('reports a create refusal after the role check as a group plan or setting problem', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(
        42,
        400,
        'Insufficient permissions to create Project Access Token for project 42. Check that the group plan and settings allow project access tokens.'
      )
    );

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message:
        'Cannot create bot token for project 42. Check that the group plan and settings allow project access tokens.',
    });
  });

  it('revokes the replaced project token before creating its replacement', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );

    const adapterCalls: string[] = [];
    mockRotateProjectAccessToken.mockImplementationOnce(async () => {
      adapterCalls.push('rotate');
      throw new Error('rotation failed');
    });
    mockRevokeProjectAccessToken.mockImplementationOnce(async () => {
      adapterCalls.push('revoke');
    });
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      adapterCalls.push('create');
      return {
        id: 888,
        name: 'Kilo Code Review Bot',
        token: '$$CREDENTIAL_QWERTYUIOPAS:L$$',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      '$$CREDENTIAL_QWERTYUIOPAS:L$$'
    );

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(adapterCalls).toEqual(['rotate', 'revoke', 'create']);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      777,
      'https://gitlab.com',
      undefined
    );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '888' })
    );
  });

  it('refuses an enrolled project token creation when the integration is suspended before persistence', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'gitlab-fixture-pat',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockFetchGitLabCredential.mockImplementation(async (_actor, selector) => ({
      status: 'available' as const,
      token:
        selector.credential === 'integration' ? 'gitlab-fixture-pat' : 'fixture-project-token-a',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: false,
    }));
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          integration_status: 'suspended',
          suspended_at: new Date().toISOString(),
          suspended_by: 'suspension-writer',
        })
        .where(eq(platform_integrations.id, connected.integration.id));
      return {
        id: 909,
        name: 'Kilo Code Review Bot',
        token: 'fixture-project-token-a',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: GITLAB_RECONNECT_REQUIRED_MESSAGE });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'gitlab-fixture-pat',
      42,
      909,
      'https://gitlab.com'
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        )
    ).resolves.toEqual([]);
  });

  it('refuses an enrolled project token rotation when the integration is suspended before persistence', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'gitlab-fixture-pat',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const projectCredential = and(
      eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
      eq(platform_access_token_credentials.provider_resource_id, '42')
    );
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(projectCredential);
    mockRotateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          integration_status: 'suspended',
          suspended_at: new Date().toISOString(),
          suspended_by: 'suspension-writer',
        })
        .where(eq(platform_integrations.id, connected.integration.id));
      return {
        id: 999,
        name: 'Kilo Code Review Bot',
        token: 'fixture-project-token-b',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });
    mockRevokeProjectAccessToken.mockClear();
    mockFetchGitLabCredential.mockImplementation(async (_actor, selector) => ({
      status: 'available' as const,
      token:
        selector.credential === 'integration' ? 'gitlab-fixture-pat' : 'fixture-project-token-a',
      instanceUrl: 'https://gitlab.com',
      glabIsOAuth2: false,
    }));

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: GITLAB_RECONNECT_REQUIRED_MESSAGE });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'gitlab-fixture-pat',
      42,
      999,
      'https://gitlab.com'
    );
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(projectCredential);
    expect(stored).toEqual(
      expect.objectContaining({
        credential_version: 1,
        provider_metadata: expect.objectContaining({ providerCredentialId: '777' }),
      })
    );
  });

  it('revokes a rotated project token whose new value could not be stored', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const projectCredential = and(
      eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
      eq(platform_access_token_credentials.provider_resource_id, '42')
    );
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(projectCredential);
    mockRotateProjectAccessToken.mockImplementationOnce(async () => {
      // A concurrent writer moves the stored generation while GitLab rotates, so the
      // rotated value can no longer be stored over the generation this run observed.
      await db
        .update(platform_access_token_credentials)
        .set({
          credential_version: sql`${platform_access_token_credentials.credential_version} + 1`,
        })
        .where(projectCredential);
      return {
        id: 999,
        name: 'Kilo Code Review Bot',
        token: 'glpat-rotated-unstored',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });
    mockRevokeProjectAccessToken.mockClear();

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toThrow();

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      expect.anything(),
      999,
      'https://gitlab.com'
    );
  });

  it('keeps the stored project token when a failed rotation cannot revoke it', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockRotateProjectAccessToken.mockRejectedValueOnce(new Error('rotation failed'));
    mockCreateProjectAccessToken.mockClear();
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(42, 403, 'x')
    );

    const refusal = await getOrCreateProjectAccessToken(integration, 42, {
      userId: user.id,
    }).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('GitLab refused the connected credential');
    expect(refusalMessage).toContain(
      'Disconnect the integration, then reconnect the current instance with a credential that can revoke them.'
    );

    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '777' })
    );
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a replacement when the stored instance record cannot be read', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    await db
      .update(platform_integrations)
      .set({ metadata: null })
      .where(eq(platform_integrations.id, connected.integration.id));
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockRotateProjectAccessToken.mockRejectedValueOnce(new Error('rotation failed'));
    mockCreateProjectAccessToken.mockClear();

    const refusal = await getOrCreateProjectAccessToken(integration, 42, {
      userId: user.id,
    }).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('the stored GitLab instance address could not be used');
    expect(refusalMessage).toContain(
      'Ask Kilo support to repair the stored integration record, then reconnect.'
    );
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
  });

  it('retries an unconfirmed revocation before refusing the replacement', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockRotateProjectAccessToken.mockRejectedValueOnce(new Error('rotation failed'));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );
    mockCreateProjectAccessToken.mockClear();

    const refusal = await getOrCreateProjectAccessToken(integration, 42, {
      userId: user.id,
    }).catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const refusalMessage = refusal instanceof Error ? refusal.message : '';
    expect(refusalMessage).toContain('a revocation could not be confirmed');
    expect(refusalMessage).toContain('Try again in a moment.');
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(2);
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '777' })
    );
  });

  it('creates the replacement when the retried revocation succeeds', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockRotateProjectAccessToken.mockRejectedValueOnce(new Error('rotation failed'));
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenRevocationError(42, 503, 'GitLab responded with HTTP 503.')
    );
    mockCreateProjectAccessToken.mockImplementationOnce(async () => ({
      id: 888,
      name: 'Kilo Code Review Bot',
      token: '$$CREDENTIAL_QWERTYUIOPAS:L$$',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    }));

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      '$$CREDENTIAL_QWERTYUIOPAS:L$$'
    );

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(2);
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '888' })
    );
  });

  it('settles only the credential the failed rotation tried to replace', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );

    mockRotateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_access_token_credentials)
        .set({
          provider_metadata: {
            providerCredentialId: '888',
            expiresOn: '2027-07-13',
            authorizedAccountId: '123',
          },
        })
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        );
      throw new Error('rotation failed');
    });
    mockRevokeProjectAccessToken.mockClear();
    mockCreateProjectAccessToken.mockClear();

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '888' })
    );
  });

  it('refuses a replacement when another writer settles the replaced credential first', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    let [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const nearExpiry = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    await db
      .update(platform_access_token_credentials)
      .set({
        provider_metadata: {
          providerCredentialId: '777',
          expiresOn: nearExpiry,
          authorizedAccountId: '123',
        },
      })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockRotateProjectAccessToken.mockRejectedValueOnce(new Error('rotation failed'));
    mockRevokeProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_access_token_credentials)
        .set({
          credential_version: 2,
          provider_metadata: {
            providerCredentialId: '888',
            expiresOn: '2027-07-13',
            authorizedAccountId: '123',
          },
        })
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        );
    });
    mockCreateProjectAccessToken.mockClear();

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(mockRevokeProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      777,
      'https://gitlab.com',
      undefined
    );
    expect(mockCreateProjectAccessToken).not.toHaveBeenCalled();
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential.provider_metadata).toEqual(
      expect.objectContaining({ providerCredentialId: '888' })
    );
    expect(credential.credential_version).toBe(2);
  });

  it('revokes a legacy project token and fences unattended consent when the connected account changes', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const root = `review-installation:${connected.integration.id}`;
    const grant = randomUUID();
    const [config] = await db
      .insert(agent_configs)
      .values({
        agent_type: 'code_review',
        platform: 'gitlab',
        owned_by_user_id: user.id,
        created_by: user.id,
        runtime_state: {
          uts_work_grants: { [root]: grant },
          uts_work_grant_integrations: { [root]: connected.integration.id },
        },
      })
      .returning();
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-legacy',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'x',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidatePersonalAccessToken.mockResolvedValueOnce({
      ...validationResult,
      user: { ...validationResult.user, id: 456, username: 'other-user' },
    });

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-second-token',
      'https://gitlab.com',
      user.id
    );

    const [updated] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(result.success).toBe(true);
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-second-token',
      '99',
      999,
      'https://gitlab.com',
      undefined
    );
    expect(updated.metadata).toEqual(expect.objectContaining({ project_tokens: {} }));
    const [fenced] = await db
      .select({ state: agent_configs.runtime_state })
      .from(agent_configs)
      .where(eq(agent_configs.id, config.id));
    const [retired] = await db
      .select()
      .from(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grant));
    expect(retired).toMatchObject({ grant_id: grant, target: root });
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, grant));
    expect(fenced?.state?.uts_work_grants).toEqual({});
  });

  it('keeps a legacy project token entry when the account change cannot revoke it', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: {
            '99': {
              token_id: 999,
              token: 'glpat-legacy',
              expires_at: '2027-07-13',
              created_at: '2026-07-13T00:00:00.000Z',
              name: 'x',
            },
          },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    mockValidatePersonalAccessToken.mockResolvedValueOnce({
      ...validationResult,
      user: { ...validationResult.user, id: 456, username: 'other-user' },
    });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(
      new GitLabProjectAccessTokenPermissionError(99, 403, 'x')
    );

    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-second-token',
      'https://gitlab.com',
      user.id
    );

    const [updated] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(result.success).toBe(true);
    expect(updated.metadata).toEqual(
      expect.objectContaining({
        project_tokens: { '99': expect.objectContaining({ token_id: 999 }) },
      })
    );
  });

  it('rotates the webhook secret and clears configured webhooks when the connected account changes', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const existingMetadata = integration.metadata as Record<string, unknown>;
    const initialWebhookSecret = existingMetadata.webhook_secret;
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...existingMetadata,
          configured_webhooks: {
            '42': { hook_id: 77, created_at: '2026-07-13T00:00:00.000Z' },
          },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));

    await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-same-account-token',
      'https://gitlab.com',
      user.id
    );

    const [sameAccount] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(sameAccount.metadata).toEqual(
      expect.objectContaining({
        webhook_secret: initialWebhookSecret,
        configured_webhooks: {
          '42': { hook_id: 77, created_at: '2026-07-13T00:00:00.000Z' },
        },
      })
    );

    mockValidatePersonalAccessToken.mockResolvedValueOnce({
      ...validationResult,
      user: { ...validationResult.user, id: 456, username: 'other-user' },
    });
    const result = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-second-token',
      'https://gitlab.com',
      user.id
    );

    const [accountChanged] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const updatedMetadata = accountChanged.metadata as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(updatedMetadata.webhook_secret).toEqual(expect.any(String));
    expect(updatedMetadata.webhook_secret).not.toBe(initialWebhookSecret);
    expect(updatedMetadata).not.toHaveProperty('configured_webhooks');
  });

  it('refuses an unenrolled runtime creation when an enrollment lands before persistence', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      // An enrollment commits while the provider mints the token.
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`${platform_integrations.metadata} || '{"uts_forge_grant":{"grant_id":"238a9b15-98de-4725-8f31-ce816725e00f"}}'::jsonb`,
        })
        .where(eq(platform_integrations.id, connected.integration.id));
      return {
        id: 909,
        name: 'Kilo Code Review Bot',
        token: 'glpat-unenrolled-orphan',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: GITLAB_RECONNECT_REQUIRED_MESSAGE });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      909,
      'https://gitlab.com'
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        )
    ).resolves.toEqual([]);
  });

  it('replaces an expired fallback token instead of releasing it', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-expired-token',
      expires_at: '2026-07-14',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockValidateProjectAccessToken.mockResolvedValueOnce({
      status: 'unverified',
      reason: 'transport',
      httpStatus: 503,
    });
    mockFetchGitLabCredential.mockClear();

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );
    expect(mockRotateProjectAccessToken).not.toHaveBeenCalled();
    expect(mockValidateProjectAccessToken).not.toHaveBeenCalled();
    expect(mockFetchGitLabCredential).not.toHaveBeenCalledWith(
      { userId: user.id },
      expect.objectContaining({ credential: 'project-exact' })
    );
    const [replaced] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(replaced?.provider_metadata).toMatchObject({
      providerCredentialId: '777',
      expiresOn: '2027-07-13',
    });
  });

  it('durably retains a created token whose compensating revocation fails', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    const grantMetadata = JSON.stringify({
      uts_forge_grant: { grant_id: randomUUID() },
    });
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`${platform_integrations.metadata} || ${grantMetadata}::jsonb`,
        })
        .where(eq(platform_integrations.id, connected.integration.id));
      return {
        id: 909,
        name: 'Kilo Code Review Bot',
        token: 'glpat-unrevoked-orphan',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(new Error('provider unreachable'));

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: GITLAB_RECONNECT_REQUIRED_MESSAGE });
    const [withRetained] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(withRetained?.metadata).toMatchObject({
      unrevoked_project_token_ids: {
        '42': [{ tokenId: 909, instanceUrl: 'https://gitlab.com' }],
      },
    });
    await expect(listProjectIdsWithStoredTokens(withRetained)).resolves.toContain('42');

    await expect(
      removeStoredProjectAccessToken(withRetained, 42, { userToken: 'glpat-primary-token' })
    ).resolves.toEqual({ outcome: 'removed' });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      909,
      'https://gitlab.com',
      undefined
    );
    const [cleaned] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(cleaned?.metadata).not.toHaveProperty('unrevoked_project_token_ids');
  });

  it('binds retained orphan handles to their original instance', async () => {
    const oldInstance = 'https://gitlab-old.example';
    const newInstance = 'https://gitlab-new.example';
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      oldInstance,
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockFetchGitLabCredential.mockResolvedValueOnce({
      status: 'available' as const,
      token: 'glpat-primary-token',
      instanceUrl: oldInstance,
      glabIsOAuth2: false,
    });
    const switchedMetadata = JSON.stringify({
      uts_forge_grant: { grant_id: randomUUID() },
      gitlab_instance_url: newInstance,
    });
    mockCreateProjectAccessToken.mockImplementationOnce(async () => {
      await db
        .update(platform_integrations)
        .set({
          metadata: sql`${platform_integrations.metadata} || ${switchedMetadata}::jsonb`,
        })
        .where(eq(platform_integrations.id, connected.integration.id));
      return {
        id: 909,
        name: 'Kilo Code Review Bot',
        token: 'glpat-old-instance-orphan',
        expires_at: '2027-07-13',
        scopes: ['api', 'self_rotate'],
        access_level: 30,
        active: true,
        revoked: false,
        created_at: '2026-07-13T00:00:00.000Z',
        last_used_at: null,
        user_id: 123,
      };
    });
    mockRevokeProjectAccessToken.mockRejectedValueOnce(new Error('old instance unreachable'));

    await expect(
      getOrCreateProjectAccessToken(integration, 42, { userId: user.id })
    ).rejects.toThrow('GitLab integration changed while storing project credential');
    const [switched] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(switched?.metadata).toMatchObject({
      gitlab_instance_url: newInstance,
      unrevoked_project_token_ids: {
        '42': [{ tokenId: 909, instanceUrl: oldInstance }],
      },
    });

    // Cleanup on the new instance must not target the old instance's token or drop its handle.
    mockRevokeProjectAccessToken.mockClear();
    await expect(
      removeStoredProjectAccessToken(switched, 42, { userToken: 'glpat-primary-token' })
    ).resolves.toEqual({ outcome: 'retained', retryable: false, reason: 'provider_unconfirmed' });
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
    const [kept] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(kept?.metadata).toMatchObject({
      unrevoked_project_token_ids: {
        '42': [{ tokenId: 909, instanceUrl: oldInstance }],
      },
    });

    // Switching back to the original instance through the real reconnect settles and prunes it.
    await expect(
      connectWithPAT(
        { type: 'user', id: user.id },
        'glpat-old-reconnect-token',
        oldInstance,
        user.id
      )
    ).resolves.toMatchObject({ success: true });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-old-reconnect-token',
      '42',
      909,
      oldInstance,
      expect.any(AbortSignal)
    );
    const [cleared] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(cleared?.metadata).not.toHaveProperty('unrevoked_project_token_ids');
  });

  it('refuses a stale snapshot when the live instance changed', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab-old.example',
      user.id
    );
    const [stale] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockFetchGitLabCredential.mockResolvedValueOnce({
      status: 'available' as const,
      token: 'glpat-primary-token',
      instanceUrl: 'https://gitlab-old.example',
      glabIsOAuth2: false,
    });
    await getOrCreateProjectAccessToken(stale, 42, { userId: user.id });
    const liveInstanceMetadata = JSON.stringify({
      gitlab_instance_url: 'https://gitlab-new.example',
    });
    await db
      .update(platform_integrations)
      .set({ metadata: sql`${platform_integrations.metadata} || ${liveInstanceMetadata}::jsonb` })
      .where(eq(platform_integrations.id, connected.integration.id));
    // The switched integration carries a project token on the new instance.
    await db
      .update(platform_access_token_credentials)
      .set({ provider_base_url: 'https://gitlab-new.example' })
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    mockRevokeProjectAccessToken.mockClear();

    await expect(
      removeStoredProjectAccessToken(stale, 42, { userToken: 'glpat-primary-token' })
    ).resolves.toEqual({
      outcome: 'retained',
      retryable: false,
      reason: 'stored_handle_changed',
    });
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
  });

  it('persists confirmed retained revocations before the settlement budget aborts', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const retainedMetadata = JSON.stringify({
      unrevoked_project_token_ids: {
        '42': [{ tokenId: 909, instanceUrl: 'https://gitlab.com' }],
        '43': [{ tokenId: 910, instanceUrl: 'https://gitlab.com' }],
      },
    });
    await db
      .update(platform_integrations)
      .set({ metadata: sql`${platform_integrations.metadata} || ${retainedMetadata}::jsonb` })
      .where(eq(platform_integrations.id, connected.integration.id));
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    const controller = new AbortController();
    const secondEntered = Promise.withResolvers<void>();
    mockRevokeProjectAccessToken.mockImplementation(
      async (_token, _project, tokenId, _url, signal) => {
        if (tokenId === 910) {
          secondEntered.resolve();
          const stalled = Promise.withResolvers<void>();
          if (signal?.aborted) throw new Error('aborted');
          signal?.addEventListener('abort', () => stalled.reject(new Error('aborted')), {
            once: true,
          });
          await stalled.promise;
        }
      }
    );

    const pendingFirst = settleUnrevokedProjectTokenHandlesForInstance({
      integrationId: integration.id,
      instanceUrl: 'https://gitlab.com',
      userToken: 'glpat-primary-token',
      signal: controller.signal,
    });
    await secondEntered.promise;
    controller.abort(new Error('budget elapsed'));
    const first = await pendingFirst;
    expect(first.blockingProjectIds).toEqual(['43']);
    const [afterFirst] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(afterFirst?.metadata).toMatchObject({
      unrevoked_project_token_ids: {
        '43': [{ tokenId: 910, instanceUrl: 'https://gitlab.com' }],
      },
    });
    expect(afterFirst?.metadata).not.toMatchObject({
      unrevoked_project_token_ids: { '42': expect.anything() },
    });

    mockRevokeProjectAccessToken.mockImplementation(async () => undefined);
    await expect(
      settleUnrevokedProjectTokenHandlesForInstance({
        integrationId: integration.id,
        instanceUrl: 'https://gitlab.com',
        userToken: 'glpat-primary-token',
      })
    ).resolves.toMatchObject({ blockingProjectIds: [] });
    const [cleared] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(cleared?.metadata).not.toHaveProperty('unrevoked_project_token_ids');
  });

  it('settles distinct expired fallback handles before creating a replacement', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-expired-row',
      expires_at: '2026-07-14',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: { '42': { token_id: 888 } },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    const [withLegacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });

    await expect(getOrCreateProjectAccessToken(withLegacy, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      777,
      'https://gitlab.com',
      undefined
    );
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      '42',
      888,
      'https://gitlab.com',
      undefined
    );
  });

  it('preserves a distinct legacy handle when its revocation fails', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-expired-row',
      expires_at: '2026-07-14',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          project_tokens: { '42': { token_id: 888 } },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    const [withLegacy] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockRevokeProjectAccessToken.mockImplementation(async (_token, _project, tokenId) => {
      if (tokenId === 888) throw new Error('legacy token unreachable');
    });
    const createsBefore = mockCreateProjectAccessToken.mock.calls.length;

    await expect(
      getOrCreateProjectAccessToken(withLegacy, 42, { userId: user.id })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mockCreateProjectAccessToken.mock.calls.length).toBe(createsBefore);
    const [kept] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    expect(kept?.metadata).toMatchObject({ project_tokens: { '42': { token_id: 888 } } });
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(stored).toBeDefined();
  });

  it('treats today and earlier expiry dates as expired', () => {
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    expect(isProjectAccessTokenExpired(today.toISOString().slice(0, 10))).toBe(true);
    expect(isProjectAccessTokenExpired(tomorrow.toISOString().slice(0, 10))).toBe(false);
  });

  it('reuses an expiring token without rotation on an unenrolled fallback', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-fixture01',
      expires_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const [initialCredential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );

    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockFetchGitLabCredential.mockClear();

    await expect(getOrCreateProjectAccessToken(integration, 42, { userId: user.id })).resolves.toBe(
      'glpat-fixture00'
    );
    expect(mockRotateProjectAccessToken).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockFetchGitLabCredential).toHaveBeenCalledWith(
      { userId: user.id },
      expect.objectContaining({ credential: 'project-exact', projectId: '42' }),
      'runtime',
      undefined,
      expect.objectContaining({ kind: 'unenrolled' })
    );
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(stored?.credential_version).toBe(initialCredential?.credential_version);
    expect(stored?.token_encrypted).toBe(initialCredential?.token_encrypted);
  });

  it('waits on the integration lifecycle lock before the row lock', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));

    const lifecycleKey = `gitlab-integration:${integration.id}`;
    const holding = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lifecycleKey}, 0))`);
      await tx.execute(
        sql`SELECT 1 FROM platform_integrations WHERE id = ${integration.id} FOR UPDATE`
      );
      holding.resolve();
      await releaseHolder.promise;
      await tx
        .update(platform_integrations)
        .set({
          metadata: sql`COALESCE(metadata, '{}'::jsonb) || '{"reconnect_marker":true}'::jsonb`,
        })
        .where(eq(platform_integrations.id, integration.id));
    });
    await holding.promise;

    const pending = getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const abort = new AbortController();
    const waitingForLock = (async () => {
      const deadline = Date.now() + 5000;
      while (!abort.signal.aborted && Date.now() < deadline) {
        const waiting = await db.execute(sql`
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `);
        if (waiting.rows.length > 0) return 'waiting';
        const tick = Promise.withResolvers<void>();
        setImmediate(() => tick.resolve());
        await tick.promise;
      }
      return 'timeout';
    })();
    let progress: string;
    try {
      progress = await Promise.race([
        waitingForLock,
        pending.then(
          () => 'completed',
          () => 'completed'
        ),
      ]);
    } finally {
      abort.abort();
      await waitingForLock;
      releaseHolder.resolve();
    }
    await holder;

    expect(progress).toBe('waiting');
    await expect(pending).resolves.toBe('glpat-fixture00');
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(stored?.credential_version).toBe(1);
  });

  it('serializes the credential write behind the agent-config lock', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    jest.mocked(forgeGrantModule.gitLabForgeBearer).mockResolvedValueOnce({ kind: 'unenrolled' });
    mockCreateProjectAccessToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      token: 'glpat-serialized-orphan',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: true,
      revoked: false,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });

    const lockKey = `agent-config:user:${user.id}:gitlab:code_review`;
    const holding = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      holding.resolve();
      await releaseHolder.promise;
      // Commit the deselection only after this transaction holds the config lock.
      await tx
        .update(agent_configs)
        .set({
          config: { repository_selection_mode: 'selected', selected_repository_ids: [43] },
        })
        .where(eq(agent_configs.owned_by_user_id, user.id));
    });
    await holding.promise;

    const pending = getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const abort = new AbortController();
    const waitingForLock = (async () => {
      const deadline = Date.now() + 5000;
      while (!abort.signal.aborted && Date.now() < deadline) {
        const waiting = await db.execute(sql`
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `);
        if (waiting.rows.length > 0) return 'waiting';
        const tick = Promise.withResolvers<void>();
        setImmediate(() => tick.resolve());
        await tick.promise;
      }
      return 'timeout';
    })();
    let progress: string;
    try {
      progress = await Promise.race([
        waitingForLock,
        pending.then(
          () => 'completed',
          () => 'completed'
        ),
      ]);
    } finally {
      abort.abort();
      await waitingForLock;
      releaseHolder.resolve();
    }
    await holder;

    expect(progress).toBe('waiting');
    await expect(pending).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: GITLAB_RECONNECT_REQUIRED_MESSAGE,
    });
    expect(mockRevokeProjectAccessToken).toHaveBeenCalledWith(
      'glpat-primary-token',
      42,
      777,
      'https://gitlab.com'
    );
    await expect(
      db
        .select()
        .from(platform_access_token_credentials)
        .where(
          and(
            eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
            eq(platform_access_token_credentials.provider_resource_id, '42')
          )
        )
    ).resolves.toEqual([]);
  });

  it('keeps explicit enrollment provisioning outside the runtime fallback fence', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    // A re-enrollment prepares projects while a previous binding key is still present.
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(integration.metadata as Record<string, unknown>),
          uts_forge_grant: { grant_id: randomUUID() },
        },
      })
      .where(eq(platform_integrations.id, connected.integration.id));
    const grantId = randomUUID();
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: user.id }, user.id)
    ).resolves.toBe('enrolled');
    const [credential] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, connected.integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    expect(credential).toBeDefined();
    const [enrolled] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const binding = readGitLabForgeGrantBinding(enrolled?.metadata);
    expect(binding?.grant_id).toBe(grantId);
    expect(binding?.projects['42']).toMatchObject({
      credential_id: credential?.id,
      credential_version: credential?.credential_version,
    });
  });

  const instanceUrl = `https://git${'lab'}.com`;
  const credentialMock = mockFetchGitLabCredential;
  const accessLevelMock = mockFetchGitLabProjectAccessLevel;
  const rotateTokenMock = mockRotateProjectAccessToken;

  async function seedEnrollmentWithStoredProjectToken() {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'fixture-pat',
      instanceUrl,
      user.id
    );
    const [config] = await db
      .insert(agent_configs)
      .values({
        owned_by_user_id: user.id,
        agent_type: 'code_review',
        platform: 'gitlab',
        created_by: user.id,
        is_enabled: true,
        config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
      })
      .returning();
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const projectToken = await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const [stored] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, integration.id),
          eq(platform_access_token_credentials.provider_resource_id, '42')
        )
      );
    if (!config || !integration || !stored) throw new Error('Missing enrollment fixture');
    return { user, integration, config, stored, projectToken };
  }

  type EnrollmentFixture = Awaited<ReturnType<typeof seedEnrollmentWithStoredProjectToken>>;

  function brokerReadProjectExact() {
    return credentialMock.mock.calls.some((call: unknown[]) => {
      const selector = call[1] as { credential?: string } | undefined;
      return selector?.credential === 'project-exact';
    });
  }

  function boundProject(fixture: EnrollmentFixture, token: string) {
    return {
      credential_id: fixture.stored.id,
      credential_version: fixture.stored.credential_version,
      token_digest: createHash('sha256').update(token).digest('hex'),
    };
  }

  async function lastRotatedProjectToken(): Promise<string> {
    const rotated = rotateTokenMock.mock.results.at(-1);
    if (rotated === undefined || rotated.type !== 'return') {
      throw new Error('Missing rotated project token');
    }
    const value = await (rotated.value as ReturnType<typeof rotateTokenMock>);
    if (!value.token) throw new Error('Missing rotated project token');
    return value.token;
  }

  async function setGrantMetadata(fixture: EnrollmentFixture, grant: unknown) {
    await db
      .update(platform_integrations)
      .set({
        metadata: {
          ...(fixture.integration.metadata as Record<string, unknown>),
          uts_forge_grant: grant,
        },
      })
      .where(eq(platform_integrations.id, fixture.integration.id));
  }

  it('reuses a provider-checked live binding during enrollment without a project credential broker read', async () => {
    const fixture = await seedEnrollmentWithStoredProjectToken();
    const projectSource = boundProject(fixture, fixture.projectToken);
    await setGrantMetadata(fixture, {
      grant_id: randomUUID(),
      subject_user_id: fixture.user.id,
      organization_id: null,
      provider_account_id: fixture.integration.platform_account_id ?? '123',
      config_id: fixture.config.id,
      config_revision: fixture.config.config_revision,
      projects: { '42': projectSource },
    });
    credentialMock.mockClear();
    mockGetToken.mockClear();
    const grantId = randomUUID();
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
    ).resolves.toBe('enrolled');

    expect(mockGetToken).toHaveBeenCalledWith(
      expect.any(String),
      '42',
      777,
      instanceUrl,
      expect.any(AbortSignal)
    );
    expect(brokerReadProjectExact()).toBe(false);
    expect(rotateTokenMock).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    const [enrolled] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, fixture.integration.id));
    expect(readGitLabForgeGrantBinding(enrolled?.metadata)?.projects['42']).toEqual(projectSource);
  });

  it('keeps a live binding when the stored token probe is unconfirmed', async () => {
    const fixture = await seedEnrollmentWithStoredProjectToken();
    const projectSource = boundProject(fixture, fixture.projectToken);
    await setGrantMetadata(fixture, {
      grant_id: randomUUID(),
      subject_user_id: fixture.user.id,
      organization_id: null,
      provider_account_id: fixture.integration.platform_account_id ?? '123',
      config_id: fixture.config.id,
      config_revision: fixture.config.config_revision,
      projects: { '42': projectSource },
    });
    credentialMock.mockClear();
    mockGetToken.mockRejectedValueOnce(new Error('provider unavailable'));
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId: randomUUID() });

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
    ).resolves.toBe('enrolled');

    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(rotateTokenMock).not.toHaveBeenCalled();
    expect(brokerReadProjectExact()).toBe(false);
    const [enrolled] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, fixture.integration.id));
    expect(readGitLabForgeGrantBinding(enrolled?.metadata)?.projects['42']).toEqual(projectSource);
  });

  it.each([
    ['a project the connection credential cannot see', null],
    ['a project role below Maintainer', GITLAB_ACCESS_LEVELS.DEVELOPER],
  ] as const)(
    'keeps a live binding when the stored token lookup is missing for %s',
    async (_name: string, accessLevel: number | null) => {
      const fixture = await seedEnrollmentWithStoredProjectToken();
      const projectSource = boundProject(fixture, fixture.projectToken);
      await setGrantMetadata(fixture, {
        grant_id: randomUUID(),
        subject_user_id: fixture.user.id,
        organization_id: null,
        provider_account_id: fixture.integration.platform_account_id ?? '123',
        config_id: fixture.config.id,
        config_revision: fixture.config.config_revision,
        projects: { '42': projectSource },
      });
      credentialMock.mockClear();
      mockGetToken.mockClear();
      accessLevelMock.mockClear();
      mockGetToken.mockResolvedValueOnce(null);
      accessLevelMock.mockResolvedValueOnce(accessLevel);
      mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId: randomUUID() });

      await expect(
        enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
      ).resolves.toBe('enrolled');

      expect(mockGetToken).toHaveBeenCalledTimes(1);
      expect(accessLevelMock).toHaveBeenCalledWith(
        expect.any(String),
        '42',
        instanceUrl,
        expect.any(AbortSignal)
      );
      expect(rotateTokenMock).not.toHaveBeenCalled();
      expect(brokerReadProjectExact()).toBe(false);
      const [enrolled] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, fixture.integration.id));
      expect(readGitLabForgeGrantBinding(enrolled?.metadata)?.projects['42']).toEqual(
        projectSource
      );
    }
  );

  it('replaces a missing stored project credential when the connection credential manages the project', async () => {
    const fixture = await seedEnrollmentWithStoredProjectToken();
    await setGrantMetadata(fixture, {
      grant_id: randomUUID(),
      subject_user_id: fixture.user.id,
      organization_id: null,
      provider_account_id: fixture.integration.platform_account_id ?? '123',
      config_id: fixture.config.id,
      config_revision: fixture.config.config_revision,
      projects: { '42': boundProject(fixture, fixture.projectToken) },
    });
    credentialMock.mockClear();
    mockGetToken.mockClear();
    accessLevelMock.mockClear();
    rotateTokenMock.mockClear();
    mockGetToken.mockResolvedValueOnce(null);
    const grantId = randomUUID();
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
    ).resolves.toBe('enrolled');

    expect(accessLevelMock).toHaveBeenCalledWith(
      expect.any(String),
      '42',
      instanceUrl,
      expect.any(AbortSignal)
    );
    expect(rotateTokenMock).toHaveBeenCalledTimes(1);
    expect(brokerReadProjectExact()).toBe(false);
    const [replaced] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.id, fixture.stored.id));
    const [enrolled] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, fixture.integration.id));
    expect(replaced?.credential_version).toBe(fixture.stored.credential_version + 1);
    expect(readGitLabForgeGrantBinding(enrolled?.metadata)?.projects['42']).toEqual({
      credential_id: fixture.stored.id,
      credential_version: replaced?.credential_version,
      token_digest: createHash('sha256')
        .update(await lastRotatedProjectToken())
        .digest('hex'),
    });
  });

  it('replaces a revoked stored project credential during enrollment instead of rebinding it', async () => {
    const fixture = await seedEnrollmentWithStoredProjectToken();
    await setGrantMetadata(fixture, {
      grant_id: randomUUID(),
      subject_user_id: fixture.user.id,
      organization_id: null,
      provider_account_id: fixture.integration.platform_account_id ?? '123',
      config_id: fixture.config.id,
      config_revision: fixture.config.config_revision,
      projects: { '42': boundProject(fixture, fixture.projectToken) },
    });
    credentialMock.mockClear();
    mockGetToken.mockResolvedValueOnce({
      id: 777,
      name: 'Kilo Code Review Bot',
      expires_at: '2027-07-13',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      active: false,
      revoked: true,
      created_at: '2026-07-13T00:00:00.000Z',
      last_used_at: null,
      user_id: 123,
    });
    const grantId = randomUUID();
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });

    await expect(
      enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
    ).resolves.toBe('enrolled');

    expect(rotateTokenMock).toHaveBeenCalledTimes(1);
    expect(brokerReadProjectExact()).toBe(false);
    const [replaced] = await db
      .select()
      .from(platform_access_token_credentials)
      .where(eq(platform_access_token_credentials.id, fixture.stored.id));
    const [enrolled] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, fixture.integration.id));
    expect(replaced?.credential_version).toBe(fixture.stored.credential_version + 1);
    expect(readGitLabForgeGrantBinding(enrolled?.metadata)?.projects['42']).toEqual({
      credential_id: fixture.stored.id,
      credential_version: replaced?.credential_version,
      token_digest: createHash('sha256')
        .update(await lastRotatedProjectToken())
        .digest('hex'),
    });
  });

  it.each([
    [
      'an unbound project',
      () => ({
        projects: {},
      }),
    ],
    ['a retired binding tombstone', () => null],
  ])(
    'rotates a stored project credential during enrollment for %s without a project credential broker read',
    async (
      _name: string,
      grantValue: (fixture: EnrollmentFixture) => { projects: Record<string, never> } | null
    ) => {
      const fixture = await seedEnrollmentWithStoredProjectToken();
      const grant = grantValue(fixture);
      await setGrantMetadata(
        fixture,
        grant === null
          ? null
          : {
              grant_id: randomUUID(),
              subject_user_id: fixture.user.id,
              organization_id: null,
              provider_account_id: fixture.integration.platform_account_id ?? '123',
              config_id: fixture.config.id,
              config_revision: fixture.config.config_revision,
              ...grant,
            }
      );
      credentialMock.mockClear();
      const grantId = randomUUID();
      mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId });

      await expect(
        enrollSelectedGitLabProjects({ type: 'user', id: fixture.user.id }, fixture.user.id)
      ).resolves.toBe('enrolled');

      expect(rotateTokenMock).toHaveBeenCalledTimes(1);
      expect(brokerReadProjectExact()).toBe(false);
      const [enrolled] = await db
        .select()
        .from(platform_integrations)
        .where(eq(platform_integrations.id, fixture.integration.id));
      const binding = readGitLabForgeGrantBinding(enrolled?.metadata);
      expect(binding?.grant_id).toBe(grantId);
      expect(binding?.projects['42']).toMatchObject({
        credential_id: fixture.stored.id,
        credential_version: fixture.stored.credential_version + 1,
        token_digest: createHash('sha256')
          .update(await lastRotatedProjectToken())
          .digest('hex'),
      });
    }
  );

  it('refuses a primary credential read whose budget already ended', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      getValidGitLabToken(
        { id: randomUUID(), metadata: { gitlab_instance_url: 'https://gitlab.com' } },
        { userId: 'fixture-user' },
        controller.signal
      )
    ).rejects.toThrow(/aborted/i);
    expect(mockFetchGitLabCredential).not.toHaveBeenCalled();
  });

  it('stops a project probe whose budget ended without rotating or settling', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    await db.insert(agent_configs).values({
      owned_by_user_id: user.id,
      agent_type: 'code_review',
      platform: 'gitlab',
      created_by: user.id,
      is_enabled: true,
      config: { repository_selection_mode: 'selected', selected_repository_ids: [42] },
    });
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    // Seed a healthy, non-expiring project credential so enrolment probes it.
    await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });
    const controller = new AbortController();
    mockValidateProjectAccessToken.mockImplementationOnce(async () => {
      controller.abort();
      return { status: 'unverified', reason: 'transport' };
    });
    mockCreateGitForgeGrant.mockResolvedValueOnce({ kind: 'created', grantId: randomUUID() });

    await expect(
      enrollSelectedGitLabProjects(
        { type: 'user', id: user.id },
        user.id,
        undefined,
        undefined,
        undefined,
        {
          signal: controller.signal,
          throwOnEnrollmentFailure: false,
        }
      )
    ).rejects.toThrow(/aborted/i);

    expect(mockValidateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockRotateProjectAccessToken).not.toHaveBeenCalled();
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
    expect(mockRevokeProjectAccessToken).not.toHaveBeenCalled();
  });

  it('retries a transient 5xx access-level lookup once before creating a project token', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    mockFetchGitLabProjectAccessLevel
      .mockRejectedValueOnce(
        new GitLabProjectAccessTokenRequestError(
          '42',
          503,
          'GitLab project access level fetch failed: 503'
        )
      )
      .mockResolvedValueOnce(GITLAB_ACCESS_LEVELS.MAINTAINER);

    const token = await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    expect(token).toBeTruthy();
    expect(mockFetchGitLabProjectAccessLevel).toHaveBeenCalledTimes(2);
    expect(mockCreateProjectAccessToken).toHaveBeenCalledTimes(1);
  });

  it('retries transient forge-bearer unavailability before failing runtime token provisioning', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    const bearerMock = jest.mocked(forgeGrantModule.gitLabForgeBearer);
    bearerMock.mockClear();
    bearerMock
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValueOnce({ kind: 'token', token: 'uts-recovered', actor: { userId: user.id } });

    const token = await getOrCreateProjectAccessToken(integration, 42, { userId: user.id });

    expect(token).toBeTruthy();
    expect(bearerMock).toHaveBeenCalledTimes(2);
  });

  it('does not resolve a forge bearer when the caller signal is already aborted', async () => {
    const user = await insertTestUser();
    const connected = await connectWithPAT(
      { type: 'user', id: user.id },
      'glpat-primary-token',
      'https://gitlab.com',
      user.id
    );
    const [integration] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, connected.integration.id));
    const forgeGrantModule = jest.requireMock<typeof ForgeGrantModule>(
      '@/lib/integrations/platforms/gitlab/forge-grant'
    );
    const bearerMock = jest.mocked(forgeGrantModule.gitLabForgeBearer);
    bearerMock.mockClear();

    const controller = new AbortController();
    controller.abort(new DOMException('already aborted', 'AbortError'));

    await expect(
      getOrCreateProjectAccessToken(
        integration,
        42,
        { userId: user.id },
        undefined,
        controller.signal
      )
    ).rejects.toThrow(/aborted/i);

    expect(bearerMock).not.toHaveBeenCalled();
  });
});
