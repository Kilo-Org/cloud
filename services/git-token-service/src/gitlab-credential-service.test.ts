import { createHash, generateKeyPairSync } from 'node:crypto';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  GITLAB_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  GITLAB_PERSONAL_ACCESS_TOKEN_ENVELOPE_SCHEME,
  GITLAB_PROJECT_ACCESS_TOKEN_ENVELOPE_SCHEME,
  buildGitLabOAuthCredentialAad,
  buildGitLabPersonalAccessTokenAad,
  buildGitLabProjectAccessTokenAad,
  type GitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { describe, expect, it } from 'vitest';
import { GitLabCredentialCrypto } from './gitlab-credential-crypto.js';
import {
  GitLabCredentialService,
  type GitLabCredentialFence,
  type GitLabCredentialStore,
} from './gitlab-credential-service.js';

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

function encryptedProjectTokenFixture(
  owner: { type: 'user'; id: string } | { type: 'org'; id: string } = {
    type: 'user',
    id: 'user-1',
  }
) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const aad = buildGitLabProjectAccessTokenAad({
    credentialId: 'project-credential-1',
    integrationId: 'integration-1',
    providerBaseUrl: 'https://gitlab.example.com',
    owner,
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

  it('resolves a matching encrypted OAuth access token while a project binding is absent', async () => {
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
          hasForgeGrantKey: true,
          forgeGrant: null,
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
        },
        credential: {
          id: 'project-credential-1',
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
      credentialId: 'project-credential-1',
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
          },
          credential: {
            id: 'project-credential-1',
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
        },
        credential: {
          id: 'project-credential-1',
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

describe('GitLabCredentialService workflow grant reads', () => {
  const grantId = '0b6b2a43-4e55-4d9a-9d5e-9a0f4c7a1d11';
  const otherOrg = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
  const projectSource = {
    credential_id: 'project-credential-1',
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

  function serviceFor(
    parent: Partial<Parameters<typeof parentWith>[0]> = {},
    markUsed: (fence: GitLabCredentialFence) => Promise<boolean> = async () => true,
    expiresOn = '2027-07-13'
  ) {
    const resolvedParent = parentWith(parent);
    const fixture = encryptedProjectTokenFixture(
      resolvedParent.ownedByOrganizationId
        ? { type: 'org', id: resolvedParent.ownedByOrganizationId }
        : { type: 'user', id: 'user-1' }
    );
    const store: GitLabCredentialStore = {
      findCredential: async () => ({
        parent: resolvedParent,
        credential: {
          id: 'project-credential-1',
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
      markUsed,
    };
    return new GitLabCredentialService(store, fixture.crypto);
  }

  function parentWith(overrides: {
    forgeGrant?: GitLabForgeGrantBinding | null;
    providerSubjectId?: string | null;
    hasForgeGrantKey?: boolean;
    projectSelected?: boolean;
    ownedByUserId?: string | null;
    ownedByOrganizationId?: string | null;
  }) {
    return {
      integrationId: 'integration-1',
      platform: 'gitlab',
      integrationType: 'oauth',
      integrationStatus: 'active',
      ownedByUserId: 'user-1',
      ownedByOrganizationId: null,
      providerBaseUrl: 'https://gitlab.example.com',
      providerSubjectId: '77',
      forgeGrant: grant,
      ...overrides,
    };
  }

  const project = {
    credential: 'project-exact',
    integrationId: 'integration-1',
    projectId: '42',
  } as const;

  it('releases the enabled project credential for the stored grant', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({}, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(
      service.getCredential({ userId: 'user-1' }, project, grantId)
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(fences).toHaveLength(1);
    expect(fences[0]).toMatchObject({
      credentialTable: 'access-token',
      integrationId: 'integration-1',
      credentialId: 'project-credential-1',
      credentialVersion: 3,
      workflow: { binding: grant },
    });
    expect(fences[0]?.unenrolledFallback).toBeUndefined();
  });

  it.each([
    ['another grant', {}, { userId: 'user-1' }, project, '2c5e1c9a-6a77-4a55-9a43-5c1d1e0f9b22'],
    ['no stored grant', { forgeGrant: null }, { userId: 'user-1' }, project, grantId],
    [
      'a subject that is not the grant subject',
      { forgeGrant: { ...grant, subject_user_id: 'user-2' } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'another tenant',
      { forgeGrant: { ...grant, organization_id: otherOrg } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a project outside the grant',
      { forgeGrant: { ...grant, projects: {} } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a different source version',
      { forgeGrant: { ...grant, projects: { '42': { ...projectSource, credential_version: 2 } } } },
      { userId: 'user-1' },
      project,
      grantId,
    ],
    [
      'a different token under the same source version',
      {
        forgeGrant: {
          ...grant,
          projects: { '42': { ...projectSource, token_digest: '0'.repeat(64) } },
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
      serviceFor({ forgeGrant: null }).getCredential({ userId: 'user-1' }, project)
    ).resolves.toMatchObject({ status: 'available' });
  });

  it('refuses the claimed unenrolled fallback once the integration carries a grant key', async () => {
    for (const hasForgeGrantKey of [true, undefined]) {
      await expect(
        serviceFor({ forgeGrant: null, hasForgeGrantKey }).getCredential(
          { userId: 'user-1' },
          project,
          undefined,
          { unenrolledFallback: true }
        )
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  });

  it('refuses the project fallback for a project the enabled reviewer does not select', async () => {
    const service = serviceFor({
      forgeGrant: null,
      hasForgeGrantKey: false,
      projectSelected: false,
    });
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses an expired project fallback credential', async () => {
    const service = serviceFor(
      { forgeGrant: null, hasForgeGrantKey: false, projectSelected: true },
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
      { forgeGrant: null, hasForgeGrantKey: false, projectSelected: true },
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
    expect(fences[0]?.workflow).toBeUndefined();
    expect(fences[0]?.unenrolledFallback).toEqual({
      projectId: '42',
      ownerUserId: 'user-1',
      ownerOrgId: null,
    });
  });

  it('refuses when an enrollment or deselection commits before the last-use fence', async () => {
    const service = serviceFor(
      { forgeGrant: null, hasForgeGrantKey: false, projectSelected: true },
      async () => false
    );
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, {
        unenrolledFallback: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses a non-workflow RPC read when the forge-grant binding is tombstoned or malformed', async () => {
    for (const parent of [
      { forgeGrant: null, hasForgeGrantKey: true },
      { forgeGrant: undefined, hasForgeGrantKey: true },
    ]) {
      await expect(
        serviceFor(parent).getCredential({ userId: 'user-1' }, project)
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  });

  it('refuses an expired project credential on non-workflow RPC and enrollment reads', async () => {
    const expired = serviceFor(
      { forgeGrant: null, hasForgeGrantKey: false, projectSelected: true },
      async () => true,
      '2026-01-01'
    );
    await expect(expired.getCredential({ userId: 'user-1' }, project)).resolves.toEqual({
      status: 'reconnect_required',
    });
    const enrollmentExpired = serviceFor(
      { forgeGrant: null, hasForgeGrantKey: true },
      async () => true,
      '2026-01-01'
    );
    await expect(
      enrollmentExpired.getCredential({ userId: 'user-1' }, project, undefined, {
        enrollment: true,
      })
    ).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('allows an unexpired enrollment read while the binding is tombstoned', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({ forgeGrant: null, hasForgeGrantKey: true }, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(
      service.getCredential({ userId: 'user-1' }, project, undefined, { enrollment: true })
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(fences).toHaveLength(1);
    expect(fences[0]?.workflow).toBeUndefined();
    expect(fences[0]?.unenrolledFallback).toBeUndefined();
  });

  it('validates the active binding and applies the workflow fence on non-workflow RPC reads', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor({ forgeGrant: grant, hasForgeGrantKey: true }, async fence => {
      fences.push(fence);
      return true;
    });
    await expect(service.getCredential({ userId: 'user-1' }, project)).resolves.toMatchObject({
      status: 'available',
      token: 'glpat-project-secret',
    });
    expect(fences[0]?.workflow?.binding).toEqual(grant);
    expect(fences[0]?.unenrolledFallback).toBeUndefined();

    for (const parent of [
      { forgeGrant: { ...grant, provider_account_id: '99' }, hasForgeGrantKey: true },
      { forgeGrant: { ...grant, subject_user_id: 'user-2' }, hasForgeGrantKey: true },
      {
        forgeGrant: { ...grant, organization_id: otherOrg },
        hasForgeGrantKey: true,
      },
      { forgeGrant: { ...grant, projects: {} }, hasForgeGrantKey: true },
      {
        forgeGrant: { ...grant, projects: { '42': { ...projectSource, credential_version: 2 } } },
        hasForgeGrantKey: true,
      },
      {
        forgeGrant: {
          ...grant,
          projects: { '42': { ...projectSource, token_digest: '0'.repeat(64) } },
        },
        hasForgeGrantKey: true,
      },
    ]) {
      await expect(
        serviceFor(parent).getCredential({ userId: 'user-1' }, project)
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  });

  it('allows an org member to read an actively bound org project credential', async () => {
    const fences: GitLabCredentialFence[] = [];
    const orgGrant = { ...grant, organization_id: otherOrg, subject_user_id: 'owner-1' };
    const service = serviceFor(
      {
        forgeGrant: orgGrant,
        hasForgeGrantKey: true,
        ownedByUserId: null,
        ownedByOrganizationId: otherOrg,
      },
      async fence => {
        fences.push(fence);
        return true;
      }
    );
    await expect(
      service.getCredential({ userId: 'bot-user', orgId: otherOrg }, project)
    ).resolves.toMatchObject({ status: 'available', token: 'glpat-project-secret' });
    expect(fences[0]?.workflow?.binding).toEqual(orgGrant);

    for (const mismatchedOrgId of [null, '11111111-1111-4111-8111-111111111111']) {
      await expect(
        serviceFor({
          forgeGrant: { ...orgGrant, organization_id: mismatchedOrgId },
          hasForgeGrantKey: true,
          ownedByUserId: null,
          ownedByOrganizationId: otherOrg,
        }).getCredential({ userId: 'bot-user', orgId: otherOrg }, project)
      ).resolves.toEqual({ status: 'reconnect_required' });
    }
  });

  it('releases and fences a never-enrolled project credential without an explicit fallback flag', async () => {
    const fences: GitLabCredentialFence[] = [];
    const service = serviceFor(
      { forgeGrant: null, hasForgeGrantKey: false, projectSelected: true },
      async fence => {
        fences.push(fence);
        return true;
      }
    );
    await expect(service.getCredential({ userId: 'user-1' }, project)).resolves.toMatchObject({
      status: 'available',
      token: 'glpat-project-secret',
    });
    expect(fences[0]?.unenrolledFallback).toEqual({
      projectId: '42',
      ownerUserId: 'user-1',
      ownerOrgId: null,
    });

    await expect(
      serviceFor({
        forgeGrant: null,
        hasForgeGrantKey: false,
        projectSelected: false,
      }).getCredential({ userId: 'user-1' }, project)
    ).resolves.toEqual({ status: 'reconnect_required' });
  });
});
