import { createHash, generateKeyPairSync } from 'node:crypto';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { describe, expect, it, vi } from 'vitest';
import { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import {
  GITLAB_ENROLLMENT_READ_COMPAT_UNTIL_MS,
  GitLabCredentialService,
  classifyGitLabForgeGrantState,
  type GitLabCredentialFence,
  type GitLabCredentialParent,
  type GitLabCredentialStore,
  type GitLabForgeGrantState,
} from './gitlab-credential-service.js';
import {
  GITLAB_OAUTH_REFRESH_BUFFER_MS,
  needsGitLabOAuthRefresh,
} from './lib/gitlab-oauth-expiry.js';
import type { AuthorizedGitLabIntegration } from './gitlab-lookup-service.js';

const now = '2026-07-13T12:00:00.000Z';

function encryptedPatFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const aad = buildGitLabPersonalAccessTokenAad({
    credentialId: 'credential-1',
    integrationId: 'integration-1',
    providerBaseUrl: 'https://gitlab.example.com',
    owner: { type: 'user', id: 'user-1' },
    authorizedByUserId: 'user-1',
    credentialVersion: 1,
  });
  return {
    crypto: new GitLabCredentialCrypto({
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKey).toString('base64'),
    }),
    tokenEncrypted: encryptKeyedEnvelope(
      'glpat-secret',
      GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
      { keyId: 'active', publicKeyPem: publicKey },
      aad
    ),
  };
}

function encryptedOAuthFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const aad = buildGitLabOAuthCredentialAad({
    credentialId: 'oauth-credential-1',
    integrationId: 'integration-1',
    providerBaseUrl: 'https://gitlab.example.com',
    owner: { type: 'user', id: 'user-1' },
    authorizedByUserId: 'user-1',
    credentialVersion: 1,
    kind: 'access',
  });
  return {
    crypto: new GitLabCredentialCrypto({
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKey).toString('base64'),
    }),
    tokenEncrypted: encryptKeyedEnvelope(
      'oauth-access-secret',
      GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      { keyId: 'active', publicKeyPem: publicKey },
      aad
    ),
  };
}

function encryptedProjectTokenFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const aad = buildGitLabProjectAccessTokenAad({
    credentialId: '00000000-0000-4000-8000-000000000001',
    integrationId: 'integration-1',
    providerBaseUrl: 'https://gitlab.example.com',
    owner: { type: 'user', id: 'user-1' },
    providerResourceId: '42',
    credentialVersion: 3,
  });
  return {
    crypto: new GitLabCredentialCrypto({
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKey).toString('base64'),
      BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKey).toString('base64'),
    }),
    tokenEncrypted: encryptKeyedEnvelope(
      'glpat-project-secret',
      GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
      { keyId: 'active', publicKeyPem: publicKey },
      aad
    ),
  };
}

describe('needsGitLabOAuthRefresh', () => {
  it('treats credentials as due at or before exactly five minutes before expiry', () => {
    const nowMs = Date.parse(now);
    expect(GITLAB_OAUTH_REFRESH_BUFFER_MS).toBe(5 * 60 * 1000);
    expect(needsGitLabOAuthRefresh(null, nowMs)).toBe(true);
    expect(needsGitLabOAuthRefresh('', nowMs)).toBe(true);
    expect(needsGitLabOAuthRefresh('2026-07-13T12:05:00.000Z', nowMs)).toBe(true);
    expect(needsGitLabOAuthRefresh('2026-07-13T12:05:00.001Z', nowMs)).toBe(false);
    expect(needsGitLabOAuthRefresh('not-a-date', nowMs)).toBe(false);
  });
});

describe('GitLabCredentialService', () => {
  it('resolves a matching encrypted integration PAT', async () => {
    const fixture = encryptedPatFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: {
          integrationId: 'integration-1',
          platform: 'gitlab',
          integrationType: 'pat',
          integrationStatus: 'active',
          ownedByUserId: 'user-1',
          ownedByOrganizationId: null,
          providerBaseUrl: 'https://gitlab.example.com',
        },
        credential: {
          id: 'credential-1',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'personal_access_token',
          provider_resource_id: null,
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: 'user-1',
          provider_metadata: {},
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 1,
          last_validated_at: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => false,
      verifyFence: async () => true,
      markUsed: async () => true,
    };

    await expect(
      new GitLabCredentialService(store, fixture.crypto).getCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: 'integration-1' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'glpat-secret',
      instanceUrl: 'https://gitlab.example.com',
      integrationId: 'integration-1',
      glabIsOAuth2: false,
      credentialId: 'credential-1',
      credentialVersion: 1,
      source: { type: 'integration' },
    });
  });

  it('resolves a matching encrypted OAuth access token', async () => {
    const fixture = encryptedOAuthFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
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
          id: 'oauth-credential-1',
          platform_integration_id: 'integration-1',
          authorized_by_user_id: 'user-1',
          provider_subject_id: '123',
          provider_subject_login: 'octocat',
          provider_base_url: 'https://gitlab.example.com',
          access_token_encrypted: fixture.tokenEncrypted,
          access_token_expires_at: '2027-07-13T14:00:00.000Z',
          refresh_token_encrypted: 'encrypted-refresh-token',
          refresh_token_expires_at: null,
          oauth_client_secret_encrypted: null,
          credential_version: 1,
          revoked_at: null,
          revocation_reason: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => false,
      verifyFence: async () => true,
      markUsed: async () => true,
    };

    await expect(
      new GitLabCredentialService(store, fixture.crypto).getCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: 'integration-1' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'oauth-access-secret',
      instanceUrl: 'https://gitlab.example.com',
      integrationId: 'integration-1',
      glabIsOAuth2: true,
      credentialId: 'oauth-credential-1',
      credentialVersion: 1,
      source: { type: 'integration' },
    });
  });

  it.each([
    ['exactly at the refresh buffer', '2026-07-13T12:05:00.000Z', 'temporarily_unavailable'],
    ['just after the refresh buffer', '2026-07-13T12:05:00.001Z', 'available'],
  ])(
    'gates OAuth refresh when expiry is %s',
    async (_label, accessTokenExpiresAt, expectedStatus) => {
      const fixture = encryptedOAuthFixture();
      const store: GitLabCredentialStore = {
        findCredential: async () => ({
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
            id: 'oauth-credential-1',
            platform_integration_id: 'integration-1',
            authorized_by_user_id: 'user-1',
            provider_subject_id: '123',
            provider_subject_login: 'octocat',
            provider_base_url: 'https://gitlab.example.com',
            access_token_encrypted: fixture.tokenEncrypted,
            access_token_expires_at: accessTokenExpiresAt,
            refresh_token_encrypted: 'encrypted-refresh-token',
            refresh_token_expires_at: null,
            oauth_client_secret_encrypted: null,
            credential_version: 1,
            revoked_at: null,
            revocation_reason: null,
            last_used_at: null,
            created_at: now,
            updated_at: now,
          },
        }),
        hasProjectCredentialCandidates: async () => false,
        verifyFence: async () => true,
        markUsed: async () => true,
      };

      const result = await new GitLabCredentialService(store, fixture.crypto, undefined, () =>
        Date.parse(now)
      ).getCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: 'integration-1' }
      );

      expect(result.status).toBe(expectedStatus);
      if (expectedStatus === 'available') {
        expect(result).toMatchObject({ token: 'oauth-access-secret' });
      }
    }
  );

  it('refreshes an expired OAuth credential through the locked refresher', async () => {
    const fixture = encryptedOAuthFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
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
          id: 'oauth-credential-1',
          platform_integration_id: 'integration-1',
          authorized_by_user_id: 'user-1',
          provider_subject_id: '123',
          provider_subject_login: 'octocat',
          provider_base_url: 'https://gitlab.example.com',
          access_token_encrypted: fixture.tokenEncrypted,
          access_token_expires_at: '2020-01-01T00:00:00.000Z',
          refresh_token_encrypted: 'encrypted-refresh-token',
          refresh_token_expires_at: null,
          oauth_client_secret_encrypted: null,
          credential_version: 1,
          revoked_at: null,
          revocation_reason: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => false,
      verifyFence: async () => true,
      markUsed: async () => true,
    };

    await expect(
      new GitLabCredentialService(store, fixture.crypto, {
        refresh: async () => ({
          status: 'available',
          token: 'refreshed-oauth-secret',
          credentialVersion: 2,
        }),
      }).getCredential(
        { userId: 'user-1' },
        { credential: 'integration', integrationId: 'integration-1' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'refreshed-oauth-secret',
      instanceUrl: 'https://gitlab.example.com',
      integrationId: 'integration-1',
      glabIsOAuth2: true,
      credentialId: 'oauth-credential-1',
      credentialVersion: 2,
      source: { type: 'integration' },
    });
  });

  it('resolves only the exact encrypted project credential', async () => {
    const fixture = encryptedProjectTokenFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: {
          integrationId: 'integration-1',
          platform: 'gitlab',
          integrationType: 'oauth',
          integrationStatus: 'active',
          ownedByUserId: 'user-1',
          ownedByOrganizationId: null,
          providerBaseUrl: 'https://gitlab.example.com',
          providerSubjectId: '123',
          forgeGrantState: { status: 'absent' },
        },
        credential: {
          id: '00000000-0000-4000-8000-000000000001',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: '42',
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: null,
          provider_metadata: {
            providerCredentialId: '314',
            expiresOn: '2027-07-13',
            authorizedAccountId: '123',
          },
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 3,
          last_validated_at: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => false,
      verifyFence: async () => true,
      markUsed: async () => true,
    };

    await expect(
      new GitLabCredentialService(store, fixture.crypto).getCredential(
        { userId: 'user-1' },
        { credential: 'project-exact', integrationId: 'integration-1', projectId: '42' }
      )
    ).resolves.toEqual({
      status: 'available',
      token: 'glpat-project-secret',
      instanceUrl: 'https://gitlab.example.com',
      integrationId: 'integration-1',
      glabIsOAuth2: false,
      credentialId: '00000000-0000-4000-8000-000000000001',
      credentialVersion: 3,
      source: { type: 'project', projectId: '42' },
    });
  });

  it.each([
    ['a second account', { authorizedAccountId: '456' }],
    ['an unusable row', { unusableReason: 'account-changed' }],
    ['no recorded account', {}],
  ] as const)(
    'serves only a project credential recorded for the connected account: %s',
    async (_description, recordedMetadata) => {
      const fixture = encryptedProjectTokenFixture();
      const store: GitLabCredentialStore = {
        findCredential: async () => ({
          parent: {
            integrationId: 'integration-1',
            platform: 'gitlab',
            integrationType: 'oauth',
            integrationStatus: 'active',
            ownedByUserId: 'user-1',
            ownedByOrganizationId: null,
            providerBaseUrl: 'https://gitlab.example.com',
            providerSubjectId: '123',
            forgeGrantState: { status: 'absent' },
          },
          credential: {
            id: '00000000-0000-4000-8000-000000000001',
            platform_integration_id: 'integration-1',
            token_encrypted: fixture.tokenEncrypted,
            expires_at: null,
            provider_credential_type: 'project_access_token',
            provider_resource_id: '42',
            provider_base_url: 'https://gitlab.example.com',
            authorized_by_user_id: null,
            provider_metadata: {
              providerCredentialId: '314',
              expiresOn: '2027-07-13',
              ...recordedMetadata,
            },
            provider_scopes: null,
            provider_verified_at: null,
            credential_version: 3,
            last_validated_at: null,
            last_used_at: null,
            created_at: now,
            updated_at: now,
          },
        }),
        hasProjectCredentialCandidates: async () => false,
        verifyFence: async () => true,
        markUsed: async () => true,
      };

      await expect(
        new GitLabCredentialService(store, fixture.crypto).getCredential(
          { userId: 'user-1' },
          { credential: 'project-exact', integrationId: 'integration-1', projectId: '42' }
        )
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  );

  it('serves a project credential recorded for the connected account', async () => {
    const fixture = encryptedProjectTokenFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: {
          integrationId: 'integration-1',
          platform: 'gitlab',
          integrationType: 'oauth',
          integrationStatus: 'active',
          ownedByUserId: 'user-1',
          ownedByOrganizationId: null,
          providerBaseUrl: 'https://gitlab.example.com',
          providerSubjectId: '123',
          forgeGrantState: { status: 'absent' },
        },
        credential: {
          id: '00000000-0000-4000-8000-000000000001',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: '42',
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: null,
          provider_metadata: {
            providerCredentialId: '314',
            expiresOn: '2027-07-13',
            authorizedAccountId: '123',
          },
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 3,
          last_validated_at: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => false,
      verifyFence: async () => true,
      markUsed: async () => true,
    };

    await expect(
      new GitLabCredentialService(store, fixture.crypto).getCredential(
        { userId: 'user-1' },
        { credential: 'project-exact', integrationId: 'integration-1', projectId: '42' }
      )
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
  });
});

describe('GitLabCredentialService authorized integration forwarding', () => {
  const authorizedIntegration: AuthorizedGitLabIntegration = {
    integrationId: 'integration-1',
    integrationType: 'oauth',
    accountId: '42',
    accountLogin: 'octocat',
    metadata: {
      gitlab_instance_url: 'https://gitlab.example.com',
      uts_forge_grant: { grant_id: 'grant-1' },
    } as AuthorizedGitLabIntegration['metadata'],
  };

  function serviceWithStore() {
    const store: GitLabCredentialStore = {
      findCredential: vi.fn().mockResolvedValue(null),
      hasProjectCredentialCandidates: vi.fn().mockResolvedValue(false),
      verifyFence: vi.fn().mockResolvedValue(false),
      markUsed: vi.fn().mockResolvedValue(false),
    };
    return { store, service: new GitLabCredentialService(store, { decrypt: vi.fn() } as never) };
  }

  it('forwards the optional authorized integration to the store and omits it when absent', async () => {
    const { store, service } = serviceWithStore();

    await service.getCredential(
      { userId: 'user-1' },
      { credential: 'integration', integrationId: 'integration-1' },
      undefined,
      { authorizedIntegration }
    );
    expect(store.findCredential).toHaveBeenCalledWith({
      actor: { userId: 'user-1' },
      selector: { credential: 'integration', integrationId: 'integration-1' },
      workflowGrantId: undefined,
      authorizedIntegration,
    });

    await service.getCredential(
      { userId: 'user-1' },
      { credential: 'integration', integrationId: 'integration-1' }
    );
    expect(store.findCredential).toHaveBeenLastCalledWith({
      actor: { userId: 'user-1' },
      selector: { credential: 'integration', integrationId: 'integration-1' },
      workflowGrantId: undefined,
    });
  });

  it('forwards the optional authorized integration to candidate checks and omits it when absent', async () => {
    const { store, service } = serviceWithStore();

    await service.hasProjectCredentialCandidates(
      { userId: 'user-1' },
      'integration-1',
      authorizedIntegration
    );
    expect(store.hasProjectCredentialCandidates).toHaveBeenCalledWith({
      actor: { userId: 'user-1' },
      integrationId: 'integration-1',
      authorizedIntegration,
    });

    await service.hasProjectCredentialCandidates({ userId: 'user-1' }, 'integration-1');
    expect(store.hasProjectCredentialCandidates).toHaveBeenLastCalledWith({
      actor: { userId: 'user-1' },
      integrationId: 'integration-1',
    });
  });

  it('resolves a combined authorized integration credential through the shared validation path', async () => {
    const fixture = encryptedPatFixture();
    const findCredential = vi.fn().mockResolvedValue(null);
    const findAuthorizedIntegrationCredential = vi.fn().mockResolvedValue({
      status: 'found',
      parent: {
        integrationId: 'integration-1',
        platform: 'gitlab',
        integrationType: 'pat',
        integrationStatus: 'active',
        ownedByUserId: 'user-1',
        ownedByOrganizationId: null,
        providerBaseUrl: 'https://gitlab.example.com',
      },
      credential: {
        id: 'credential-1',
        platform_integration_id: 'integration-1',
        token_encrypted: fixture.tokenEncrypted,
        expires_at: null,
        provider_credential_type: 'personal_access_token',
        provider_resource_id: null,
        provider_base_url: 'https://gitlab.example.com',
        authorized_by_user_id: 'user-1',
        provider_metadata: {},
        provider_scopes: null,
        provider_verified_at: null,
        credential_version: 1,
        last_validated_at: null,
        last_used_at: null,
        created_at: now,
        updated_at: now,
      },
    });
    const markUsed = vi.fn().mockResolvedValue(true);
    const store: GitLabCredentialStore = {
      findCredential,
      findAuthorizedIntegrationCredential,
      hasProjectCredentialCandidates: vi.fn().mockResolvedValue(false),
      verifyFence: vi.fn().mockResolvedValue(true),
      markUsed,
    };
    const service = new GitLabCredentialService(store, fixture.crypto);

    await expect(service.getAuthorizedIntegrationCredential({ userId: 'user-1' })).resolves.toEqual(
      {
        status: 'available',
        token: 'glpat-secret',
        instanceUrl: 'https://gitlab.example.com',
        integrationId: 'integration-1',
        glabIsOAuth2: false,
        credentialId: 'credential-1',
        credentialVersion: 1,
        source: { type: 'integration' },
      }
    );
    expect(findAuthorizedIntegrationCredential).toHaveBeenCalledWith({
      actor: { userId: 'user-1' },
    });
    expect(findCredential).not.toHaveBeenCalled();
    expect(markUsed).toHaveBeenCalledTimes(1);
    expect(markUsed.mock.calls[0]?.[0]).toMatchObject({
      credentialTable: 'access-token',
      integrationId: 'integration-1',
      credentialId: 'credential-1',
      credentialVersion: 1,
    });
  });

  it('forwards combined lookup failures without reading a credential', async () => {
    for (const status of [
      'database_not_configured',
      'no_integration_found',
      'invalid_org_id',
    ] as const) {
      const findCredential = vi.fn();
      const store: GitLabCredentialStore = {
        findCredential,
        findAuthorizedIntegrationCredential: vi.fn().mockResolvedValue({ status }),
        hasProjectCredentialCandidates: vi.fn(),
        verifyFence: vi.fn(),
        markUsed: vi.fn(),
      };
      const service = new GitLabCredentialService(store, { decrypt: vi.fn() } as never);

      await expect(
        service.getAuthorizedIntegrationCredential({ userId: 'user-1' })
      ).resolves.toEqual({ status });
      expect(findCredential).not.toHaveBeenCalled();
    }
  });

  it('batches candidate lookups through the store and falls back for stores without batching', async () => {
    const findProjectCredentialCandidateIntegrationIds = vi.fn().mockResolvedValue(['i1']);
    const store: GitLabCredentialStore = {
      findCredential: vi.fn(),
      hasProjectCredentialCandidates: vi.fn(),
      findProjectCredentialCandidateIntegrationIds,
      verifyFence: vi.fn(),
      markUsed: vi.fn(),
    };
    const service = new GitLabCredentialService(store, { decrypt: vi.fn() } as never);

    await expect(
      service.findProjectCredentialCandidateIntegrationIds(
        { userId: 'user-1' },
        ['i1', 'i1', 'i2'],
        [authorizedIntegration]
      )
    ).resolves.toEqual(['i1']);
    expect(findProjectCredentialCandidateIntegrationIds).toHaveBeenCalledWith({
      actor: { userId: 'user-1' },
      integrationIds: ['i1', 'i2'],
      authorizedIntegrations: [authorizedIntegration],
    });

    const hasProjectCredentialCandidates = vi.fn(
      async (input: { integrationId: string }) => input.integrationId === 'i2'
    );
    const fallbackService = new GitLabCredentialService(
      {
        findCredential: vi.fn(),
        hasProjectCredentialCandidates,
        verifyFence: vi.fn(),
        markUsed: vi.fn(),
      },
      { decrypt: vi.fn() } as never
    );
    await expect(
      fallbackService.findProjectCredentialCandidateIntegrationIds(
        { userId: 'user-1' },
        ['i1', 'i2'],
        [
          { ...authorizedIntegration, integrationId: 'i1' },
          { ...authorizedIntegration, integrationId: 'i2' },
        ]
      )
    ).resolves.toEqual(['i2']);
    expect(hasProjectCredentialCandidates).toHaveBeenNthCalledWith(1, {
      actor: { userId: 'user-1' },
      integrationId: 'i1',
      authorizedIntegration: { ...authorizedIntegration, integrationId: 'i1' },
    });
  });
});

describe('GitLabCredentialService workflow grant reads', () => {
  const grantId = '0b6b2a43-4e55-4d9a-9d5e-9a0f4c7a1d11';
  const otherOrg = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
  const projectSource = {
    credential_id: '00000000-0000-4000-8000-000000000001',
    credential_version: 3,
    token_digest: createHash('sha256').update('glpat-project-secret').digest('hex'),
  };
  const grant = {
    grant_id: grantId,
    subject_user_id: 'user-1',
    organization_id: null,
    provider_account_id: '77',
    config_id: '504d509d-6a5a-4819-b8fa-a970e47fe447',
    config_revision: 1,
    projects: { '42': projectSource },
  };

  const enrollmentReadNow = Date.parse('2026-12-24T12:00:00.000Z');

  describe('classifyGitLabForgeGrantState', () => {
    it.each([
      ['metadata without the grant key', {}, { status: 'absent' }],
      ['non-object metadata', null, { status: 'absent' }],
      ['the null tombstone', { [GITLAB_FORGE_GRANT_METADATA_KEY]: null }, { status: 'tombstone' }],
      [
        'a live binding',
        { [GITLAB_FORGE_GRANT_METADATA_KEY]: grant },
        { status: 'live', binding: grant },
      ],
      [
        'an invalid binding object',
        { [GITLAB_FORGE_GRANT_METADATA_KEY]: {} },
        { status: 'invalid' },
      ],
      [
        'an undefined binding value',
        { [GITLAB_FORGE_GRANT_METADATA_KEY]: undefined },
        { status: 'invalid' },
      ],
    ])('classifies %s', (_name, metadata, expected) => {
      expect(classifyGitLabForgeGrantState(metadata)).toEqual(expected);
    });
  });

  function serviceFor(
    parent: Partial<Parameters<typeof parentWith>[0]> = {},
    markUsed: (
      fence: GitLabCredentialFence,
      at: string,
      staleBefore?: string
    ) => Promise<boolean> = async () => true,
    expiresOn = '2027-07-13',
    verifyFence: (fence: GitLabCredentialFence) => Promise<boolean> = async () => true,
    nowMs = enrollmentReadNow
  ) {
    const fixture = encryptedProjectTokenFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: parentWith(parent),
        credential: {
          id: '00000000-0000-4000-8000-000000000001',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: '42',
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: null,
          provider_metadata: {
            providerCredentialId: '9',
            expiresOn,
            authorizedAccountId: '77',
          },
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 3,
          last_validated_at: null,
          last_used_at: null,
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => true,
      verifyFence,
      markUsed,
    };
    return new GitLabCredentialService(store, fixture.crypto, undefined, () => nowMs);
  }

  function parentWith(overrides: {
    forgeGrantState?: GitLabForgeGrantState;
    providerSubjectId?: string | null;
    projectSelected?: boolean;
  }): GitLabCredentialParent {
    return {
      integrationId: 'integration-1',
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      providerBaseUrl: 'https://gitlab.example.com',
      providerSubjectId: '77',
      forgeGrantState: { status: 'live', binding: grant },
      ...overrides,
    };
  }

  const project = {
    credential: 'project-exact',
    integrationId: 'integration-1',
    projectId: '42',
  } as const;

  it('releases the enabled project credential for the stored grant', async () => {
    await expect(
      serviceFor().getCredential({ userId: 'user-1' }, project, grantId)
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
  });

  it.each([
    ['another grant', {}, { userId: 'user-1' }, project, '2c5e1c9a-6a77-4a55-9a43-5c1d1e0f9b22'],
    [
      'no stored grant',
      { forgeGrantState: { status: 'absent' } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    ['a subject that is not the grant subject', {}, { userId: 'user-2' }, project, grantId],
    ['another tenant', {}, { userId: 'user-1', orgId: otherOrg }, project, grantId],
    [
      'a project outside the grant',
      { forgeGrantState: { status: 'live', binding: { ...grant, projects: {} } } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a different source version',
      {
        forgeGrantState: {
          status: 'live',
          binding: { ...grant, projects: { '42': { ...projectSource, credential_version: 2 } } },
        },
      },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a different token under the same source version',
      {
        forgeGrantState: {
          status: 'live',
          binding: {
            ...grant,
            projects: { '42': { ...projectSource, token_digest: '0'.repeat(64) } },
          },
        },
      },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a replaced GitLab account',
      { providerSubjectId: '78' },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'the integration credential',
      {},
      { userId: 'user-1' },
      { credential: 'integration', integrationId: 'integration-1' } as const,
      grantId,
    ],
  ] as const)('refuses %s', async (_name, parent, actor, selector, presented) => {
    await expect(serviceFor(parent).getCredential(actor, selector, presented)).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('keeps the legacy read unchanged without a grant', async () => {
    await expect(
      serviceFor({ forgeGrantState: { status: 'absent' } }).getCredential(
        { userId: 'user-1' },
        project
      )
    ).resolves.toMatchObject({ status: 'available' });
  });

  it.each([null, undefined])(
    'maps a missing integration credential (%s) to reconnect_required',
    async credential => {
      const fixture = encryptedProjectTokenFixture();
      const store: GitLabCredentialStore = {
        findCredential: async () => ({
          parent: parentWith({ forgeGrantState: { status: 'absent' } }),
          credential,
        }),
        hasProjectCredentialCandidates: async () => true,
        verifyFence: async () => true,
        markUsed: async () => true,
      };
      const nowMs = () => enrollmentReadNow;
      const service = new GitLabCredentialService(store, fixture.crypto, undefined, nowMs);

      await expect(
        service.getCredential(
          { userId: 'user-1' },
          { credential: 'integration', integrationId: 'integration-1' }
        )
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  );

  it.each([null, undefined])(
    'maps a missing exact project credential (%s) to not_connected',
    async credential => {
      const fixture = encryptedProjectTokenFixture();
      const store: GitLabCredentialStore = {
        findCredential: async () => ({
          parent: parentWith({
            forgeGrantState: { status: 'absent' },
            projectSelected: true,
          }),
          credential,
        }),
        hasProjectCredentialCandidates: async () => true,
        verifyFence: async () => true,
        markUsed: async () => true,
      };
      const nowMs = () => enrollmentReadNow;
      const service = new GitLabCredentialService(store, fixture.crypto, undefined, nowMs);

      await expect(
        service.getCredential({ userId: 'user-1' }, project, undefined, {
          unenrolledFallback: true,
        })
      ).resolves.toEqual({ status: 'not_connected' });
    }
  );

  it.each([
    ['a retired binding', { forgeGrantState: { status: 'tombstone' } }],
    ['a malformed binding', { forgeGrantState: { status: 'invalid' } }],
    ['a missing binding state', { forgeGrantState: undefined }],
    ['a deselected project', { forgeGrantState: { status: 'absent' }, projectSelected: false }],
    [
      'a live binding for a different account',
      {
        forgeGrantState: {
          status: 'live',
          binding: { ...grant, provider_account_id: '78' },
        },
      },
    ],
    [
      'a live binding for a different organization',
      {
        forgeGrantState: { status: 'live', binding: { ...grant, organization_id: otherOrg } },
      },
    ],
  ] as const)('refuses a non-workflow project read for %s', async (_name, parent) => {
    await expect(serviceFor(parent).getCredential({ userId: 'user-1' }, project)).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('refuses an expired non-workflow project credential', async () => {
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' } },
      async () => true,
      '2026-01-01'
    );
    await expect(service.getCredential({ userId: 'user-1' }, project)).resolves.toEqual({
      status: 'reconnect_required',
    });
  });

  it('attaches the absent-binding fence to a never-enrolled non-workflow project read', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({ forgeGrantState: { status: 'absent' } }, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(service.getCredential({ userId: 'user-1' }, project)).resolves.toMatchObject({
      status: 'available',
    });
    expect(fences[0]?.projectExactForgeGrant).toEqual({
      providerAccountId: '77',
      binding: null,
    });
  });

  it('attaches the live-binding fence to an enrolled non-workflow project read', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({}, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(service.getCredential({ userId: 'user-1' }, project)).resolves.toMatchObject({
      status: 'available',
    });
    expect(fences[0]?.projectExactForgeGrant).toEqual({
      providerAccountId: '77',
      binding: grant,
    });
  });

  it('releases an enrolled project credential for an older enrollment read when the binding matches', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({ projectSelected: true }, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      })
    ).resolves.toMatchObject({
      status: 'available',
      source: { type: 'project', projectId: '42' },
    });
    expect(fences[0]?.unenrolledFallback).toBeUndefined();
    expect(fences[0]?.enrollmentRead).toEqual({
      projectId: '42',
      ownerUserId: 'user-1',
      ownerOrgId: null,
      providerAccountId: '77',
      binding: grant,
    });
  });

  it('releases a retired binding credential for an older enrollment read', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor(
      { forgeGrantState: { status: 'tombstone' }, projectSelected: true },
      async fence => {
        fences.push(fence);
        return true;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      })
    ).resolves.toMatchObject({
      status: 'available',
      source: { type: 'project', projectId: '42' },
    });
    expect(fences[0]?.enrollmentRead).toEqual({
      projectId: '42',
      ownerUserId: 'user-1',
      ownerOrgId: null,
      providerAccountId: '77',
      binding: null,
    });
  });

  it.each([
    ['a deselected project', { projectSelected: false }],
    ['an unconfirmed selection', {}],
    ['a replaced GitLab account', { projectSelected: true, providerSubjectId: '78' }],
    [
      'a malformed binding value',
      { forgeGrantState: { status: 'invalid' }, projectSelected: true },
    ],
    ['a missing binding state', { forgeGrantState: undefined, projectSelected: true }],
    [
      'a different binding account',
      {
        forgeGrantState: {
          status: 'live',
          binding: { ...grant, provider_account_id: '78' },
        },
        projectSelected: true,
      },
    ],
  ] as const)('refuses an older enrollment read for %s', async (_name, parent) => {
    await expect(
      serviceFor(parent).getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('releases an older enrollment read with a stale or unbound project binding', async () => {
    const forgeGrants: GitLabForgeGrantBinding[] = [
      { ...grant, projects: { '42': { ...projectSource, credential_version: 2 } } },
      { ...grant, projects: {} },
    ];
    for (const binding of forgeGrants) {
      await expect(
        serviceFor({
          forgeGrantState: { status: 'live', binding },
          projectSelected: true,
        }).getCredential({ userId: 'user-1' }, project, undefined, {
          unenrolledFallback: true,
          enrollmentRead: true,
        })
      ).resolves.toMatchObject({ status: 'available' });
    }
  });

  it('closes the older enrollment read lane after the rollout window', async () => {
    await expect(
      serviceFor(
        { projectSelected: true },
        async () => true,
        '2027-07-13',
        async () => true,
        GITLAB_ENROLLMENT_READ_COMPAT_UNTIL_MS + 1
      ).getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses an expired older enrollment credential', async () => {
    const service = serviceFor({ projectSelected: true }, async () => true, '2026-01-01');
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
        enrollmentRead: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses the claimed unenrolled fallback once the integration carries a grant key', async () => {
    const nonAbsentStates: Array<GitLabForgeGrantState | undefined> = [
      { status: 'live', binding: grant },
      { status: 'tombstone' },
      { status: 'invalid' },
      undefined,
    ];
    for (const forgeGrantState of nonAbsentStates) {
      await expect(
        serviceFor({ forgeGrantState, projectSelected: true }).getCredential(
          { userId: 'user-1' },
          project,
          undefined,
          { unenrolledFallback: true }
        )
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  });

  it.each([false, undefined])(
    'refuses the project fallback unless the enabled reviewer selects the project (projectSelected %s)',
    async projectSelected => {
      const service = serviceFor({
        forgeGrantState: { status: 'absent' },
        projectSelected,
      });
      await expect(
        service.getCredential({ userId: 'user-1' }, project, undefined, {
          unenrolledFallback: true,
        })
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  );

  it('refuses an expired project fallback credential', async () => {
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => true,
      '2026-01-01'
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('releases the project credential for a never-enrolled integration', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async fence => {
        fences.push(fence);
        return true;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(fences[0]?.unenrolledFallback).toEqual({
      projectId: '42',
      ownerUserId: 'user-1',
      ownerOrgId: null,
      providerAccountId: '77',
    });
    expect(fences[0]?.actor).toEqual({ userId: 'user-1' });
  });

  it('refuses when an enrollment or deselection commits before the last-use fence', async () => {
    let verifies = 0;
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => false,
      '2027-07-13',
      async () => {
        verifies += 1;
        return false;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(verifies).toBe(1);
  });

  it('refuses when the fence changes before the last-use update matches zero rows', async () => {
    let verifies = 0;
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => false,
      '2027-07-13',
      async () => {
        verifies += 1;
        return false;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(verifies).toBe(1);
  });

  it('treats a zero-row last-use update as a concurrent timestamp win when the fence still holds', async () => {
    let verifies = 0;
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => false,
      '2027-07-13',
      async () => {
        verifies += 1;
        return true;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(verifies).toBe(1);
  });

  it('returns temporarily_unavailable when markUsed throws on a stale credential', async () => {
    let verifies = 0;
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => {
        throw new Error('markUsed failed');
      },
      '2027-07-13',
      async () => {
        verifies += 1;
        return true;
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(verifies).toBe(0);
  });

  it('returns temporarily_unavailable when the zero-row fallback verifyFence throws', async () => {
    let verifies = 0;
    const service = serviceFor(
      { forgeGrantState: { status: 'absent' }, projectSelected: true },
      async () => false,
      '2027-07-13',
      async () => {
        verifies += 1;
        throw new Error('verifyFence failed');
      }
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'temporarily_unavailable' });
    expect(verifies).toBe(1);
  });

  it('skips markUsed and still validates the fence when last_used_at is fresh', async () => {
    const marked: Array<[string, string | undefined]> = [];
    let verifies = 0;
    const fixture = encryptedProjectTokenFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: parentWith({
          forgeGrantState: { status: 'absent' },
          projectSelected: true,
        }),
        credential: {
          id: '00000000-0000-4000-8000-000000000001',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: '42',
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: null,
          provider_metadata: {
            providerCredentialId: '9',
            expiresOn: '2027-07-13',
            authorizedAccountId: '77',
          },
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 3,
          last_validated_at: null,
          last_used_at: new Date(Date.now() - 60_000).toISOString(),
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => true,
      verifyFence: async () => {
        verifies += 1;
        return true;
      },
      markUsed: async (_fence, at, staleBefore) => {
        marked.push([at, staleBefore]);
        return true;
      },
    };
    const service = new GitLabCredentialService(store, fixture.crypto);
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(verifies).toBe(1);
    expect(marked).toHaveLength(0);
  });

  it('marks a stale credential with a freshness predicate', async () => {
    const marked: Array<[string, string | undefined]> = [];
    let verifies = 0;
    const fixture = encryptedProjectTokenFixture();
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: parentWith({
          forgeGrantState: { status: 'absent' },
          projectSelected: true,
        }),
        credential: {
          id: '00000000-0000-4000-8000-000000000001',
          platform_integration_id: 'integration-1',
          token_encrypted: fixture.tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: '42',
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: null,
          provider_metadata: {
            providerCredentialId: '9',
            expiresOn: '2027-07-13',
            authorizedAccountId: '77',
          },
          provider_scopes: null,
          provider_verified_at: null,
          credential_version: 3,
          last_validated_at: null,
          last_used_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          created_at: now,
          updated_at: now,
        },
      }),
      hasProjectCredentialCandidates: async () => true,
      verifyFence: async () => {
        verifies += 1;
        return true;
      },
      markUsed: async (_fence, at, staleBefore) => {
        marked.push([at, staleBefore]);
        return true;
      },
    };
    const service = new GitLabCredentialService(store, fixture.crypto);
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(verifies).toBe(0);
    expect(marked).toHaveLength(1);
    expect(marked[0]?.[0]).toEqual(expect.any(String));
    expect(marked[0]?.[1]).toEqual(expect.any(String));
    expect(Date.parse(marked[0]![1]!)).toBeLessThan(Date.parse(marked[0]![0]!));
  });
});
