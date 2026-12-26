import { describe, expect, it } from 'vitest';
import {
  BITBUCKET_ACCESS_TOKEN_FAMILY_PREFIX,
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION,
  BITBUCKET_OAUTH_SCOPES,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_SCOPE_LABELS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_PERMISSION_LABELS,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES,
  formatBitbucketWorkspaceAccessTokenRequiredPermissions,
  BitbucketIntegrationMetadataSchema,
  BitbucketCachedRepositoryListResultSchema,
  BitbucketOAuthCredentialRowSchema,
  BitbucketRepositoryListResultSchema,
  BitbucketRepositoryListSchema,
  BitbucketWorkspaceAccessTokenCredentialRowSchema,
  BitbucketRepositorySchema,
  CachedBitbucketRepositorySchema,
  CachedBitbucketRepositoryListSchema,
  BitbucketWorkspaceAccessTokenMetadataSchema,
  BitbucketWorkspaceSlugSchema,
  BitbucketWorkspaceWorkflowGrantMetadataSchema,
  CanonicalBitbucketUuidSchema,
  NonEmptyBitbucketMetadataStringSchema,
  buildBitbucketCodeReviewWebhookCallbackPath,
  buildBitbucketOAuthCredentialAad,
  buildBitbucketOrganizationCredentialLockKey,
  buildBitbucketOwnerCredentialLockKey,
  buildBitbucketWorkspaceAccessTokenAad,
  getMissingBitbucketWorkspaceAccessTokenScopes,
  getUnexpectedBitbucketWorkspaceAccessTokenScopes,
  hasBitbucketAccessTokenFamilyPrefix,
  hasBitbucketWorkspaceDisconnectingMetadata,
  hasRequiredBitbucketWorkspaceAccessTokenScopes,
  isValidBitbucketRepositoryPaginationUrl,
  normalizeBitbucketOAuthScopes,
  normalizeBitbucketUuid,
  normalizeBitbucketWorkspaceAccessTokenScopes,
  parseBitbucketCodeReviewWebhookCallbackPath,
  parseBitbucketWorkspaceIdentity,
  parseBitbucketWorkspaceWorkflowGrantMetadata,
  parseCachedBitbucketRepositories,
  projectCachedBitbucketRepository,
  toCachedBitbucketRepository,
} from './bitbucket-workspace-access-token';

const aadInput = {
  credentialId: 'credential-1',
  integrationId: 'integration-1',
  organizationId: 'organization-1',
  credentialVersion: 3,
};

describe('Bitbucket Workspace Access Token contract', () => {
  it('validates the persisted Bitbucket repository cache row with a UUID id', () => {
    const row = {
      id: '123e4567-e89b-12d3-a456-426614174021',
      name: 'widgets',
      full_name: 'acme/widgets',
      private: true,
      default_branch: 'main',
    };

    const nonUuidId = {
      id: 'not-a-uuid',
      name: 'widgets',
      full_name: 'acme/widgets',
      private: true,
    };
    const withExtraKey = { ...row, unexpected: true };

    expect(CachedBitbucketRepositorySchema.parse(row)).toEqual(row);
    expect(CachedBitbucketRepositorySchema.safeParse(nonUuidId).success).toBe(false);
    expect(CachedBitbucketRepositorySchema.safeParse(withExtraKey).success).toBe(false);
    expect(CachedBitbucketRepositoryListSchema.safeParse([row]).success).toBe(true);
  });

  it('parses cached repositories with one workspace-membership and unique-identity rule', () => {
    const workspace = {
      uuid: '11111111-1111-4111-8111-111111111111',
      slug: 'acme',
    };
    const row = {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'widgets',
      full_name: 'acme/widgets',
      private: true,
      default_branch: 'main',
    };
    const projected = {
      id: row.id,
      workspaceUuid: workspace.uuid,
      name: row.name,
      fullName: row.full_name,
      private: row.private,
      defaultBranch: row.default_branch,
    };

    const parsedRow = CachedBitbucketRepositorySchema.parse(row);
    expect(projectCachedBitbucketRepository(parsedRow, workspace.uuid)).toEqual(projected);
    expect(toCachedBitbucketRepository(projected)).toEqual(row);
    expect(parseCachedBitbucketRepositories([row], '2026-07-13T12:00:00.000Z', workspace)).toEqual({
      status: 'available',
      repositories: [projected],
      syncedAt: '2026-07-13T12:00:00.000Z',
    });
    expect(
      parseCachedBitbucketRepositories(
        [{ ...row, full_name: 'other/widgets' }],
        '2026-07-13T12:00:00.000Z',
        workspace
      )
    ).toBeNull();
    expect(
      parseCachedBitbucketRepositories(
        [row, { ...row, full_name: 'acme/gadgets' }],
        '2026-07-13T12:00:00.000Z',
        workspace
      )
    ).toBeNull();
    expect(
      parseCachedBitbucketRepositories(
        [row, { ...row, id: '11111111-1111-4111-8111-111111111111' }],
        '2026-07-13T12:00:00.000Z',
        workspace
      )
    ).toBeNull();
  });

  it('shares one Bitbucket repository API and list-result contract', () => {
    const repository = {
      id: '00000000-0000-4000-8000-000000000001',
      workspaceUuid: '00000000-0000-4000-8000-000000000002',
      name: 'widgets',
      fullName: 'acme/widgets',
      private: true,
      defaultBranch: 'main',
    };

    expect(BitbucketRepositorySchema.parse(repository)).toEqual(repository);
    expect(BitbucketRepositorySchema.safeParse({ ...repository, unexpected: true }).success).toBe(
      false
    );
    expect(
      BitbucketRepositoryListSchema.safeParse(
        Array.from({ length: BITBUCKET_MAX_REPOSITORY_ITEMS }, () => repository)
      ).success
    ).toBe(true);
    expect(
      BitbucketRepositoryListSchema.safeParse(
        Array.from({ length: BITBUCKET_MAX_REPOSITORY_ITEMS + 1 }, () => repository)
      ).success
    ).toBe(false);
    expect(
      BitbucketRepositoryListResultSchema.safeParse({
        status: 'available',
        repositories: [repository],
      }).success
    ).toBe(true);
    expect(
      BitbucketCachedRepositoryListResultSchema.safeParse({
        status: 'available',
        repositories: [repository],
        syncedAt: '2026-07-13T12:00:00.000Z',
      }).success
    ).toBe(true);
    expect(
      BitbucketCachedRepositoryListResultSchema.safeParse({
        status: 'available',
        repositories: [repository],
      }).success
    ).toBe(false);
  });

  it('requires the complete legacy Bitbucket OAuth credential profile', () => {
    const row = {
      id: 'credential-1',
      platform_integration_id: 'integration-1',
      authorized_by_user_id: 'user-1',
      provider_subject_id: 'provider-user-1',
      provider_subject_login: 'octocat',
      provider_base_url: null,
      access_token_encrypted: 'access-envelope',
      access_token_expires_at: '2026-07-13T12:00:00.000Z',
      refresh_token_encrypted: 'refresh-envelope',
      refresh_token_expires_at: '2026-08-13T12:00:00.000Z',
      oauth_client_secret_encrypted: null,
      credential_version: 1,
      revoked_at: null,
      revocation_reason: null,
      last_used_at: null,
      created_at: '2026-07-13T12:00:00.000Z',
      updated_at: '2026-07-13T12:00:00.000Z',
    };

    expect(BitbucketOAuthCredentialRowSchema.parse(row)).toEqual(row);
    expect(
      BitbucketOAuthCredentialRowSchema.safeParse({ ...row, authorized_by_user_id: null }).success
    ).toBe(false);
    expect(
      BitbucketOAuthCredentialRowSchema.safeParse({ ...row, refresh_token_encrypted: null }).success
    ).toBe(false);
  });

  it('requires the complete Bitbucket workspace access-token credential profile', () => {
    const row = {
      id: 'credential-2',
      platform_integration_id: 'integration-2',
      token_encrypted: 'token-envelope',
      expires_at: null,
      provider_credential_type: 'workspace_access_token',
      provider_resource_id: null,
      provider_base_url: null,
      authorized_by_user_id: null,
      provider_metadata: null,
      provider_scopes: ['account', 'repository', 'repository:write', 'pullrequest', 'webhook'],
      provider_verified_at: '2026-07-13T12:00:00.000Z',
      credential_version: 2,
      last_validated_at: '2026-07-13T12:00:00.000Z',
      last_used_at: null,
      created_at: '2026-07-13T12:00:00.000Z',
      updated_at: '2026-07-13T12:00:00.000Z',
    };

    expect(BitbucketWorkspaceAccessTokenCredentialRowSchema.parse(row)).toEqual(row);
    expect(
      BitbucketWorkspaceAccessTokenCredentialRowSchema.safeParse({
        ...row,
        provider_scopes: null,
      }).success
    ).toBe(false);
    expect(
      BitbucketWorkspaceAccessTokenCredentialRowSchema.safeParse({
        ...row,
        last_validated_at: null,
      }).success
    ).toBe(false);
  });

  it('builds the compatible organization credential lock key', () => {
    expect(
      buildBitbucketOrganizationCredentialLockKey('123e4567-e89b-12d3-a456-426614174030')
    ).toBe('bitbucket-oauth-owner:org:123e4567-e89b-12d3-a456-426614174030');
  });

  it('builds owner credential lock keys for user and organization owners', () => {
    expect(
      buildBitbucketOwnerCredentialLockKey({
        type: 'user',
        id: '00000000-0000-4000-8000-000000000001',
      })
    ).toBe('bitbucket-oauth-owner:user:00000000-0000-4000-8000-000000000001');
    expect(
      buildBitbucketOwnerCredentialLockKey({
        type: 'org',
        id: '00000000-0000-4000-8000-000000000002',
      })
    ).toBe(buildBitbucketOrganizationCredentialLockKey('00000000-0000-4000-8000-000000000002'));
  });

  it('builds deterministic organization-owned AAD without a Kilo user', () => {
    const inputWithUser = {
      ...aadInput,
      userId: 'must-not-be-bound',
      authorizedByUserId: 'must-also-not-be-bound',
    };
    const aad = buildBitbucketWorkspaceAccessTokenAad(inputWithUser);

    expect(aad).toBe(
      JSON.stringify({
        scheme: BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        version: 1,
        platform: 'bitbucket',
        credentialId: 'credential-1',
        integrationId: 'integration-1',
        owner: { type: 'org', id: 'organization-1' },
        integrationType: 'workspace_access_token',
        credentialVersion: 3,
      })
    );
    expect(aad).not.toContain('must-not-be-bound');
    expect(aad).not.toContain('must-also-not-be-bound');
    expect(buildBitbucketWorkspaceAccessTokenAad(aadInput)).toBe(aad);
  });

  it('pins the Bitbucket OAuth credential envelope scheme, version, and AAD layout', () => {
    expect(BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME).toBe(
      'bitbucket-oauth-credential-rsa-aes-256-gcm'
    );
    expect(BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_VERSION).toBe(1);
    expect(
      buildBitbucketOAuthCredentialAad({
        credentialId: 'credential-1',
        integrationId: 'integration-1',
        owner: { type: 'org', id: '00000000-0000-4000-8000-000000000001' },
        authorizedByUserId: '00000000-0000-4000-8000-000000000002',
        kind: 'refresh',
      })
    ).toBe(
      JSON.stringify({
        scheme: 'bitbucket-oauth-credential-rsa-aes-256-gcm',
        version: 1,
        platform: 'bitbucket',
        credentialId: 'credential-1',
        integrationId: 'integration-1',
        owner: { type: 'org', id: '00000000-0000-4000-8000-000000000001' },
        authorizedByUserId: '00000000-0000-4000-8000-000000000002',
        kind: 'refresh',
      })
    );
  });

  it('normalizes observed scopes without materializing implied scopes', () => {
    expect(
      normalizeBitbucketWorkspaceAccessTokenScopes(
        ' Repository:Write, ACCOUNT  repository:write\trepository '
      )
    ).toEqual(['account', 'repository', 'repository:write']);
    expect(normalizeBitbucketWorkspaceAccessTokenScopes('repository:write account')).toEqual([
      'account',
      'repository:write',
    ]);
    expect(
      normalizeBitbucketWorkspaceAccessTokenScopes('repository:write account pullrequest')
    ).toEqual(['account', 'pullrequest', 'repository:write']);
    expect(
      normalizeBitbucketWorkspaceAccessTokenScopes('repository:write account webhook')
    ).toEqual(['account', 'repository:write', 'webhook']);
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES).toEqual([
      'account',
      'repository',
      'repository:write',
      'pullrequest',
      'webhook',
    ]);
  });

  it('reports observed scopes that Kilo did not request', () => {
    expect(
      getUnexpectedBitbucketWorkspaceAccessTokenScopes([
        'account',
        'project',
        'repository',
        'repository:write',
        'pullrequest',
        'pullrequest:write',
        'webhook',
        'repository:admin',
        'pipeline:write',
      ])
    ).toEqual(['pipeline:write', 'project', 'repository:admin']);
  });

  it('requires effective scopes without rejecting additional observed evidence', () => {
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_SCOPE_LABELS).toEqual({
      account: 'Account Read',
      repository: 'Repository Read',
      'repository:write': 'Repository Write',
      pullrequest: 'Pull request Read',
      webhook: 'Webhooks Read and Write',
    });
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_PERMISSION_LABELS).toEqual(
      BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_EFFECTIVE_SCOPES.map(
        scope => BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_SCOPE_LABELS[scope]
      )
    );
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_REQUIRED_PERMISSION_LABELS).toEqual([
      'Account Read',
      'Repository Read',
      'Repository Write',
      'Pull request Read',
      'Webhooks Read and Write',
    ]);
    expect(formatBitbucketWorkspaceAccessTokenRequiredPermissions()).toBe(
      'Account Read, Repository Read, Repository Write, Pull request Read, and Webhooks Read and Write'
    );
    expect(formatBitbucketWorkspaceAccessTokenRequiredPermissions([])).toBe('');
    expect(formatBitbucketWorkspaceAccessTokenRequiredPermissions(['Account Read'])).toBe(
      'Account Read'
    );
    expect(
      formatBitbucketWorkspaceAccessTokenRequiredPermissions(['Account Read', 'Repository Read'])
    ).toBe('Account Read and Repository Read');
    expect(hasRequiredBitbucketWorkspaceAccessTokenScopes(['account', 'repository:write'])).toBe(
      false
    );
    expect(getMissingBitbucketWorkspaceAccessTokenScopes(['account', 'repository:write'])).toEqual([
      'pullrequest',
      'webhook',
    ]);
    expect(
      hasRequiredBitbucketWorkspaceAccessTokenScopes(['account', 'repository:write', 'webhook'])
    ).toBe(false);
    expect(
      hasRequiredBitbucketWorkspaceAccessTokenScopes([
        'account',
        'repository',
        'repository:write',
        'pullrequest',
        'webhook',
      ])
    ).toBe(true);

    const observedScopes = normalizeBitbucketWorkspaceAccessTokenScopes(
      'pullrequest Repository:Write account webhook'
    );
    expect(observedScopes).toEqual(['account', 'pullrequest', 'repository:write', 'webhook']);
    expect(hasRequiredBitbucketWorkspaceAccessTokenScopes(observedScopes)).toBe(true);
    expect(getMissingBitbucketWorkspaceAccessTokenScopes(observedScopes)).toEqual([]);
    expect(
      hasRequiredBitbucketWorkspaceAccessTokenScopes(['account', 'pullrequest:write', 'webhook'])
    ).toBe(true);
    expect(
      getMissingBitbucketWorkspaceAccessTokenScopes(['account', 'pullrequest:write', 'webhook'])
    ).toEqual([]);
    expect(getMissingBitbucketWorkspaceAccessTokenScopes(['account', 'project'])).toEqual([
      'repository:write',
      'pullrequest',
      'webhook',
    ]);

    expect(hasRequiredBitbucketWorkspaceAccessTokenScopes(['account', 'repository'])).toBe(false);
    expect(
      hasRequiredBitbucketWorkspaceAccessTokenScopes(['pullrequest', 'repository:write'])
    ).toBe(false);
  });

  it('validates fixed-host repository pagination consistently', () => {
    expect(
      isValidBitbucketRepositoryPaginationUrl(
        'https://api.bitbucket.org/2.0/repositories/acme?pagelen=%35%30',
        'acme'
      )
    ).toBe(true);
    expect(
      isValidBitbucketRepositoryPaginationUrl(
        'https://api.bitbucket.org/2.0/repositories/acme?role=contributor&pagelen=50',
        'acme'
      )
    ).toBe(false);
    expect(
      isValidBitbucketRepositoryPaginationUrl(
        'https://evil.example/2.0/repositories/acme?pagelen=50',
        'acme'
      )
    ).toBe(false);
  });

  it('exposes the approved credential and invalidation vocabulary', () => {
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_PROVIDER_CREDENTIAL_TYPE).toBe(
      'workspace_access_token'
    );
    expect(BITBUCKET_WORKSPACE_ACCESS_TOKEN_INVALIDATION_REASONS).toEqual([
      'expired',
      'provider_rejected',
      'workspace_mismatch',
      'encryption_unreadable',
    ]);
  });

  it('recognizes only the unmodified Bitbucket access-token family prefix', () => {
    expect(BITBUCKET_ACCESS_TOKEN_FAMILY_PREFIX).toBe('ATCT');
    expect(hasBitbucketAccessTokenFamilyPrefix('ATCT-valid-looking-token')).toBe(true);
    expect(hasBitbucketAccessTokenFamilyPrefix(' ATCT-valid-looking-token')).toBe(false);
    expect(hasBitbucketAccessTokenFamilyPrefix('oauth-token')).toBe(false);
  });
});

describe('Bitbucket OAuth scope and integration metadata contract', () => {
  it('requests the canonical OAuth scopes in authorization order', () => {
    expect(BITBUCKET_OAUTH_SCOPES).toEqual([
      'account',
      'repository:write',
      'pullrequest',
      'webhook',
    ]);
  });

  it('normalizes legacy aliases and implication closures through one shared contract', () => {
    expect(
      normalizeBitbucketOAuthScopes(
        [
          'read:pullrequest:bitbucket-legacy',
          'pullrequest',
          'offline_access',
          'write:repository:bitbucket-legacy',
          'read:account:bitbucket-legacy',
          'admin:webhook:bitbucket-legacy',
          'snippet',
        ].join(' ')
      )
    ).toEqual({
      status: 'valid',
      scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
    });

    expect(normalizeBitbucketOAuthScopes('account repository:write webhook')).toEqual({
      status: 'invalid',
      missingScopes: ['pullrequest'],
      observedScopes: ['account', 'email', 'repository', 'repository:write', 'webhook'],
    });
  });

  it('validates the shared active and pending integration metadata schemas', () => {
    const workspace = {
      uuid: '{workspace-uuid}',
      slug: 'kilo-workspace',
      name: 'Kilo Workspace',
    };

    expect(BitbucketIntegrationMetadataSchema.parse({ state: 'active', workspace })).toEqual({
      state: 'active',
      workspace,
    });
    expect(
      BitbucketIntegrationMetadataSchema.safeParse({ state: 'active', workspace }).success
    ).toBe(true);
    expect(
      BitbucketIntegrationMetadataSchema.safeParse({
        state: 'active',
        workspace: { ...workspace, slug: 'kilo-workspace ' },
      }).success
    ).toBe(false);
    expect(
      BitbucketIntegrationMetadataSchema.safeParse({
        state: 'workspace_selection_required',
        availableWorkspaces: Array.from({ length: 501 }, (_, index) => ({
          uuid: `{workspace-${index}}`,
          slug: `workspace-${index}`,
          name: `Workspace ${index}`,
        })),
      }).success
    ).toBe(false);
  });
});

describe('Bitbucket workspace workflow grant metadata contract', () => {
  const grantId = '7d4a0f8e-2c3b-4f6a-9b1d-5e8c7a6b4d21';

  it('applies the same trimmed non-empty rules to workspace access-token metadata', () => {
    expect(NonEmptyBitbucketMetadataStringSchema.safeParse('Acme').success).toBe(true);
    expect(NonEmptyBitbucketMetadataStringSchema.safeParse(' Acme').success).toBe(false);
    expect(NonEmptyBitbucketMetadataStringSchema.safeParse('Acme ').success).toBe(false);
    expect(NonEmptyBitbucketMetadataStringSchema.safeParse('   ').success).toBe(false);
    expect(
      BitbucketWorkspaceAccessTokenMetadataSchema.safeParse({
        displayName: 'Acme',
        workflowGrantId: grantId,
        workflowGrantSubjectId: 'member-1',
      }).success
    ).toBe(true);
    expect(
      BitbucketWorkspaceAccessTokenMetadataSchema.safeParse({
        displayName: 'Acme',
        workflowGrantId: grantId,
        workflowGrantSubjectId: ' member-1',
      }).success
    ).toBe(false);
    expect(
      BitbucketWorkspaceWorkflowGrantMetadataSchema.safeParse({
        workflowGrantId: grantId,
        workflowGrantSubjectId: '   ',
      }).success
    ).toBe(false);
    expect(
      hasBitbucketWorkspaceDisconnectingMetadata({ displayName: 'Acme', disconnecting: false })
    ).toBe(true);
    expect(hasBitbucketWorkspaceDisconnectingMetadata([])).toBe(false);
  });

  it('parses valid bound and unenrolled metadata', () => {
    expect(
      parseBitbucketWorkspaceWorkflowGrantMetadata({
        displayName: 'Acme',
        workflowGrantId: grantId,
        workflowGrantSubjectId: 'member-1',
      })
    ).toEqual({
      workflowGrantId: grantId,
      workflowGrantSubjectId: 'member-1',
      hasWorkflowGrantMetadata: true,
    });
    expect(
      parseBitbucketWorkspaceWorkflowGrantMetadata({
        displayName: 'Acme',
        workflowGrantId: grantId,
      })
    ).toEqual({
      workflowGrantId: grantId,
      workflowGrantSubjectId: null,
      hasWorkflowGrantMetadata: true,
    });
    expect(parseBitbucketWorkspaceWorkflowGrantMetadata({ displayName: 'Acme' })).toEqual({
      workflowGrantId: null,
      workflowGrantSubjectId: null,
      hasWorkflowGrantMetadata: false,
    });
    expect(parseBitbucketWorkspaceWorkflowGrantMetadata(null)).toEqual({
      workflowGrantId: null,
      workflowGrantSubjectId: null,
      hasWorkflowGrantMetadata: false,
    });
  });

  it.each([
    [
      'a null subject tombstone',
      { displayName: 'Acme', workflowGrantId: grantId, workflowGrantSubjectId: null },
    ],
    [
      'a whitespace-only subject',
      { displayName: 'Acme', workflowGrantId: grantId, workflowGrantSubjectId: '   ' },
    ],
    [
      'a whitespace-padded subject',
      { displayName: 'Acme', workflowGrantId: grantId, workflowGrantSubjectId: ' member-1 ' },
    ],
    [
      'a disconnecting grant',
      { displayName: 'Acme', workflowGrantId: grantId, disconnecting: true },
    ],
    [
      'a bound grant with a disconnecting key present',
      {
        displayName: 'Acme',
        workflowGrantId: grantId,
        workflowGrantSubjectId: 'member-1',
        disconnecting: false,
      },
    ],
    ['a subject-only partial binding', { displayName: 'Acme', workflowGrantSubjectId: 'member-1' }],
    [
      'an invalid grant id alongside a subject',
      { displayName: 'Acme', workflowGrantId: null, workflowGrantSubjectId: 'member-1' },
    ],
    ['a disconnecting-only row', { displayName: 'Acme', disconnecting: false }],
  ] as const)('fails closed for %s', (_, metadata) => {
    expect(parseBitbucketWorkspaceWorkflowGrantMetadata(metadata)).toEqual({
      workflowGrantId: null,
      workflowGrantSubjectId: null,
      hasWorkflowGrantMetadata: true,
    });
  });
});

describe('Bitbucket canonical UUID contract', () => {
  const integrationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('accepts only lowercase canonical UUIDs in CanonicalBitbucketUuidSchema', () => {
    expect(CanonicalBitbucketUuidSchema.safeParse(integrationId).success).toBe(true);
    expect(CanonicalBitbucketUuidSchema.safeParse(integrationId.toUpperCase()).success).toBe(false);
    expect(CanonicalBitbucketUuidSchema.safeParse(`{${integrationId}}`).success).toBe(false);
    expect(CanonicalBitbucketUuidSchema.safeParse('not-a-uuid').success).toBe(false);
  });

  it.each([
    [integrationId, integrationId],
    [`{${integrationId}}`, integrationId],
    [`{${integrationId.toUpperCase()}}`, integrationId],
    [integrationId.toUpperCase(), integrationId],
    [` {{${integrationId}}} `, null],
    [`{{${integrationId}}}`, null],
    [`{${integrationId}`, null],
    [`${integrationId}}`, null],
    [` ${integrationId}`, null],
    [`${integrationId} `, null],
    ['not-a-uuid', null],
    ['', null],
    [null, null],
    [undefined, null],
  ] as const)('normalizes %j to %j', (input, expected) => {
    expect(normalizeBitbucketUuid(input)).toBe(expected);
  });
});

describe('Bitbucket workspace identity contract', () => {
  const workspaceUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('accepts only canonical lowercase workspace slugs of 1..255 characters', () => {
    expect(BitbucketWorkspaceSlugSchema.parse('acme')).toBe('acme');
    expect(BitbucketWorkspaceSlugSchema.safeParse('a'.repeat(255)).success).toBe(true);
    expect(BitbucketWorkspaceSlugSchema.safeParse('a'.repeat(256)).success).toBe(false);
    expect(BitbucketWorkspaceSlugSchema.safeParse('').success).toBe(false);
    expect(BitbucketWorkspaceSlugSchema.safeParse('Acme').success).toBe(false);
    expect(BitbucketWorkspaceSlugSchema.safeParse('-acme').success).toBe(false);
    expect(BitbucketWorkspaceSlugSchema.safeParse('_acme').success).toBe(false);
    expect(BitbucketWorkspaceSlugSchema.safeParse('acme/widgets').success).toBe(false);
  });

  it.each([
    [
      { uuid: workspaceUuid, slug: 'acme' },
      { uuid: workspaceUuid, slug: 'acme' },
    ],
    [
      { uuid: `{${workspaceUuid.toUpperCase()}}`, slug: 'acme' },
      { uuid: workspaceUuid, slug: 'acme' },
    ],
    [
      { uuid: workspaceUuid.toUpperCase(), slug: 'acme-1.jobs' },
      { uuid: workspaceUuid, slug: 'acme-1.jobs' },
    ],
    [{ uuid: 'not-a-uuid', slug: 'acme' }, null],
    [{ uuid: workspaceUuid, slug: 'Acme' }, null],
    [{ uuid: workspaceUuid, slug: '-acme' }, null],
    [{ uuid: workspaceUuid, slug: '' }, null],
    [{ uuid: workspaceUuid, slug: 'a'.repeat(256) }, null],
    [{ uuid: null, slug: 'acme' }, null],
    [{ uuid: workspaceUuid, slug: null }, null],
    [null, null],
    [undefined, null],
  ] as const)('parses %j to %j', (input, expected) => {
    expect(parseBitbucketWorkspaceIdentity(input)).toEqual(expected);
  });
});

describe('Bitbucket Code Reviewer webhook callback path contract', () => {
  const integrationId = '123e4567-e89b-42d3-a456-426614174000';

  it('round-trips the canonical callback path through the shared builder and parser', () => {
    const path = buildBitbucketCodeReviewWebhookCallbackPath(integrationId);

    expect(path).toBe(`/api/webhooks/bitbucket/${integrationId}`);
    expect(parseBitbucketCodeReviewWebhookCallbackPath(path)).toBe(integrationId);
  });

  it.each([
    ['a different path prefix', `/api/webhooks/bitbucket-review/${integrationId}`],
    ['a trailing slash', `/api/webhooks/bitbucket/${integrationId}/`],
    ['a non-UUID integration id', '/api/webhooks/bitbucket/not-a-uuid'],
    ['an uppercase integration id', `/api/webhooks/bitbucket/${integrationId.toUpperCase()}`],
    ['a braced integration id', `/api/webhooks/bitbucket/{${integrationId}}`],
    ['an extra path segment', `/api/webhooks/bitbucket/${integrationId}/extra`],
  ])('rejects %s', (_, path) => {
    expect(parseBitbucketCodeReviewWebhookCallbackPath(path)).toBeNull();
  });

  it('rejects non-canonical integration ids when building the callback path', () => {
    expect(() =>
      buildBitbucketCodeReviewWebhookCallbackPath(integrationId.toUpperCase())
    ).toThrow();
    expect(() => buildBitbucketCodeReviewWebhookCallbackPath(`{${integrationId}}`)).toThrow();
  });
});
