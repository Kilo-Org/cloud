import { generateKeyPairSync } from 'node:crypto';
import { getWorkerDb } from '@kilocode/db/client';
import type * as DbClientModule from '@kilocode/db/client';
import { platform_oauth_credentials } from '@kilocode/db/schema';
import { encryptKeyedEnvelope } from '@kilocode/encryption';
import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  buildBitbucketOAuthCredentialAad,
  buildBitbucketWorkspaceAccessTokenAad,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { describe, expect, it, vi } from 'vitest';
import { BitbucketApiError, type BitbucketRepository } from './bitbucket-api.js';
import {
  buildFindCachedBitbucketRepositoryQuery,
  buildOrgBitbucketRuntimeLookupQuery,
  listBitbucketRepositories,
  parseCachedBitbucketRepository,
  resolveBitbucketCapabilitySubject,
  resolveBitbucketToken,
  selectCachedBitbucketRepository,
} from './bitbucket-runtime-token-resolver.js';
import {
  BITBUCKET_API_MINIMUM_VALIDITY_MS,
  BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS,
  type BitbucketAuthorizationResult,
} from './bitbucket-authorization-service.js';
import type { BitbucketWorkspaceAccessTokenAuthorization } from './bitbucket-workspace-access-token-authorization-service.js';

const database = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  getWorkerDbCalls: 0,
  selects: 0,
  updates: 0,
}));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    getWorkerDb: (connectionString: string) => {
      if (connectionString === 'https://example.test/query-builder') {
        return actual.getWorkerDb(connectionString);
      }
      database.getWorkerDbCalls += 1;
      const selectQuery: Record<string, unknown> = {};
      selectQuery.from = () => selectQuery;
      selectQuery.innerJoin = () => selectQuery;
      selectQuery.leftJoin = () => selectQuery;
      selectQuery.where = () => selectQuery;
      selectQuery.limit = async () => {
        database.selects += 1;
        return database.row ? [database.row] : [];
      };
      const databaseMethods = {
        select: () => selectQuery,
        update: (table: unknown) => ({
          set: () => ({
            where: () => ({
              returning: async () => {
                database.updates += 1;
                if (table === platform_oauth_credentials) {
                  return [{ id: 'oauth-credential-1' }];
                }
                return [{ id: 'workspace-credential-1' }];
              },
            }),
          }),
        }),
      };
      return {
        ...databaseMethods,
        transaction: async (operation: (tx: typeof databaseMethods) => Promise<unknown>) =>
          operation(databaseMethods),
      };
    },
  };
});

const organizationId = '123e4567-e89b-12d3-a456-426614174030';
const workspaceUuid = '123e4567-e89b-12d3-a456-426614174031';
const repositoryUuid = '123e4567-e89b-12d3-a456-426614174032';
const authorization: BitbucketWorkspaceAccessTokenAuthorization = {
  status: 'available',
  token: 'ATCT-runtime-token',
  userId: 'member-1',
  organizationId,
  integrationId: '123e4567-e89b-12d3-a456-426614174033',
  credentialId: '123e4567-e89b-12d3-a456-426614174034',
  credentialVersion: 7,
  providerScopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
  workspace: { uuid: workspaceUuid, slug: 'acme' },
};
const repository: BitbucketRepository = {
  id: repositoryUuid,
  workspaceUuid,
  name: 'Widgets',
  fullName: 'acme/widgets',
  private: true,
  defaultBranch: 'main',
};
const oauthAuthorization: Extract<BitbucketAuthorizationResult, { status: 'available' }> = {
  status: 'available',
  token: 'oauth-runtime-token',
  integrationId: '123e4567-e89b-12d3-a456-426614174044',
  credentialId: '123e4567-e89b-12d3-a456-426614174045',
  workspace: { uuid: workspaceUuid, slug: 'acme', name: 'Acme' },
};

function dependencies() {
  return {
    authorizationService: {
      getAuthorization: vi.fn().mockResolvedValue(authorization),
      invalidateAuthorization: vi.fn().mockResolvedValue(undefined),
    },
    oauthAuthorizationService: {
      getAuthorization: vi.fn().mockResolvedValue({ status: 'not_connected' }),
    },
    listRepositories: vi.fn().mockResolvedValue([repository]),
    findCachedRepository: vi.fn().mockResolvedValue({ status: 'available', repository }),
  };
}

function tokenParams(overrides: Record<string, unknown> = {}) {
  return {
    userId: 'member-1',
    orgId: organizationId,
    workspaceUuid,
    repositoryUuid,
    repositoryUrl: 'https://bitbucket.org/acme/widgets.git',
    ...overrides,
  };
}

describe('Bitbucket runtime token resolver', () => {
  it('releases a grant-bearing workspace to internal callers without the fallback requirement', async () => {
    const deps = dependencies();

    await expect(
      listBitbucketRepositories(
        {} as CloudflareEnv,
        { userId: 'member-1', orgId: organizationId },
        deps
      )
    ).resolves.toMatchObject({ status: 'available' });
    expect(deps.authorizationService.getAuthorization).toHaveBeenCalledWith({
      userId: 'member-1',
      orgId: organizationId,
    });
  });

  it('requires an organization before static credential lookup', async () => {
    const deps = dependencies();

    await expect(
      resolveBitbucketToken({} as CloudflareEnv, tokenParams({ orgId: undefined }), deps)
    ).resolves.toEqual({ success: false, reason: 'invalid_request' });
    await expect(
      listBitbucketRepositories({} as CloudflareEnv, { userId: 'member-1' }, deps)
    ).resolves.toEqual({ status: 'invalid_request' });
    expect(deps.authorizationService.getAuthorization).not.toHaveBeenCalled();
    expect(deps.oauthAuthorizationService.getAuthorization).not.toHaveBeenCalled();
  });

  it('releases only the opaque token after exact cached repository validation', async () => {
    const deps = dependencies();

    await expect(resolveBitbucketToken({} as CloudflareEnv, tokenParams(), deps)).resolves.toEqual({
      success: true,
      token: 'ATCT-runtime-token',
    });
    expect(deps.authorizationService.getAuthorization).toHaveBeenCalledWith({
      userId: 'member-1',
      orgId: organizationId,
    });
    expect(deps.findCachedRepository).toHaveBeenCalledWith({
      integrationId: authorization.integrationId,
      organizationId,
      workspace: authorization.workspace,
      repositoryUuid,
    });
    expect(deps.listRepositories).not.toHaveBeenCalled();
    expect(deps.oauthAuthorizationService.getAuthorization).not.toHaveBeenCalled();
  });

  it('lists repositories through the same organization-only static authorization', async () => {
    const deps = dependencies();

    await expect(
      listBitbucketRepositories(
        {} as CloudflareEnv,
        { userId: 'member-1', orgId: organizationId },
        deps
      )
    ).resolves.toEqual({ status: 'available', repositories: [repository] });
    expect(deps.listRepositories).toHaveBeenCalledWith({
      accessToken: 'ATCT-runtime-token',
      workspace: authorization.workspace,
    });
    expect(deps.oauthAuthorizationService.getAuthorization).not.toHaveBeenCalled();
  });

  it('falls back to OAuth authorization when no Workspace Access Token is connected', async () => {
    const deps = dependencies();
    deps.authorizationService.getAuthorization.mockResolvedValue({ status: 'not_connected' });
    deps.oauthAuthorizationService.getAuthorization.mockResolvedValue(oauthAuthorization);

    await expect(
      listBitbucketRepositories(
        {} as CloudflareEnv,
        { userId: 'member-1', orgId: organizationId },
        deps
      )
    ).resolves.toEqual({ status: 'available', repositories: [repository] });
    expect(deps.oauthAuthorizationService.getAuthorization).toHaveBeenCalledWith({
      userId: 'member-1',
      orgId: organizationId,
    });
    expect(deps.listRepositories).toHaveBeenCalledWith({
      accessToken: 'oauth-runtime-token',
      workspace: oauthAuthorization.workspace,
    });
  });

  it('uses the cached repository and Cloud Agent validity threshold for OAuth tokens', async () => {
    const deps = dependencies();
    deps.authorizationService.getAuthorization.mockResolvedValue({ status: 'not_connected' });
    deps.oauthAuthorizationService.getAuthorization.mockResolvedValue(oauthAuthorization);

    await expect(resolveBitbucketToken({} as CloudflareEnv, tokenParams(), deps)).resolves.toEqual({
      success: true,
      token: 'oauth-runtime-token',
    });
    expect(deps.oauthAuthorizationService.getAuthorization).toHaveBeenCalledWith(
      { userId: 'member-1', orgId: organizationId },
      BITBUCKET_CLOUD_AGENT_MINIMUM_VALIDITY_MS
    );
    expect(deps.findCachedRepository).toHaveBeenCalledWith({
      integrationId: oauthAuthorization.integrationId,
      organizationId,
      workspace: oauthAuthorization.workspace,
      repositoryUuid,
    });
  });

  it('uses the API validity threshold for OAuth capability subjects', async () => {
    const deps = dependencies();
    deps.authorizationService.getAuthorization.mockResolvedValue({ status: 'not_connected' });
    deps.oauthAuthorizationService.getAuthorization.mockResolvedValue(oauthAuthorization);

    await expect(
      resolveBitbucketCapabilitySubject({} as CloudflareEnv, tokenParams(), deps)
    ).resolves.toEqual({
      success: true,
      subject: {
        integrationId: oauthAuthorization.integrationId,
        workspaceUuid,
        workspaceSlug: 'acme',
        repositoryUuid,
        repositoryFullName: 'acme/widgets',
        token: oauthAuthorization.token,
        oauthCredentialId: oauthAuthorization.credentialId,
      },
    });
    expect(deps.oauthAuthorizationService.getAuthorization).toHaveBeenCalledWith(
      { userId: 'member-1', orgId: organizationId },
      BITBUCKET_API_MINIMUM_VALIDITY_MS
    );
  });

  it('omits OAuth identity from workspace access token capability subjects', async () => {
    await expect(
      resolveBitbucketCapabilitySubject({} as CloudflareEnv, tokenParams(), dependencies())
    ).resolves.toEqual({
      success: true,
      subject: {
        integrationId: authorization.integrationId,
        workspaceUuid,
        workspaceSlug: 'acme',
        repositoryUuid,
        repositoryFullName: 'acme/widgets',
        token: authorization.token,
      },
    });
  });

  it('does not fall back to OAuth while a Workspace Access Token needs attention', async () => {
    const deps = dependencies();
    deps.authorizationService.getAuthorization.mockResolvedValue({ status: 'reconnect_required' });
    deps.oauthAuthorizationService.getAuthorization.mockResolvedValue(oauthAuthorization);

    await expect(
      listBitbucketRepositories(
        {} as CloudflareEnv,
        { userId: 'member-1', orgId: organizationId },
        deps
      )
    ).resolves.toEqual({ status: 'reconnect_required' });
    expect(deps.oauthAuthorizationService.getAuthorization).not.toHaveBeenCalled();
  });

  it.each([
    ['authentication_rejected', 'reconnect_required', 'provider_rejected'],
    ['insufficient_permissions', 'insufficient_permissions', null],
    ['workspace_mismatch', 'reconnect_required', 'workspace_mismatch'],
    ['rate_limited', 'temporarily_unavailable', null],
  ] as const)(
    'maps repository-list provider failure %s to %s',
    async (code, status, invalidationReason) => {
      const deps = dependencies();
      deps.listRepositories.mockRejectedValue(new BitbucketApiError(code));

      await expect(
        listBitbucketRepositories(
          {} as CloudflareEnv,
          { userId: 'member-1', orgId: organizationId },
          deps
        )
      ).resolves.toEqual({ status });
      if (invalidationReason) {
        expect(deps.authorizationService.invalidateAuthorization).toHaveBeenCalledTimes(1);
        expect(deps.authorizationService.invalidateAuthorization).toHaveBeenCalledWith(
          authorization,
          invalidationReason
        );
      } else {
        expect(deps.authorizationService.invalidateAuthorization).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['not_connected', 'not_connected'],
    ['repository_not_found', 'repository_not_found'],
    ['temporarily_unavailable', 'temporarily_unavailable'],
  ] as const)(
    'maps cached repository status %s without provider access',
    async (status, reason) => {
      const deps = dependencies();
      deps.findCachedRepository.mockResolvedValue({ status });

      await expect(
        resolveBitbucketToken({} as CloudflareEnv, tokenParams(), deps)
      ).resolves.toEqual({
        success: false,
        reason,
      });
      expect(deps.listRepositories).not.toHaveBeenCalled();
      expect(deps.authorizationService.invalidateAuthorization).not.toHaveBeenCalled();
    }
  );

  it.each([
    [{ workspaceUuid: '123e4567-e89b-12d3-a456-426614174099' }, 'workspace_mismatch'],
    [{ repositoryUrl: 'https://bitbucket.org/other/widgets.git' }, 'workspace_mismatch'],
    [{ repositoryUrl: 'https://user@bitbucket.org/acme/widgets.git' }, 'invalid_request'],
    [{ expectedIntegrationId: '123e4567-e89b-12d3-a456-426614174099' }, 'integration_mismatch'],
  ] as const)(
    'fails before provider access when request identity drifts %#',
    async (overrides, reason) => {
      const deps = dependencies();

      await expect(
        resolveBitbucketToken({} as CloudflareEnv, tokenParams(overrides), deps)
      ).resolves.toEqual({ success: false, reason });
      expect(deps.findCachedRepository).not.toHaveBeenCalled();
      expect(deps.authorizationService.invalidateAuthorization).not.toHaveBeenCalled();
    }
  );

  it.each([
    { ...repository, id: '123e4567-e89b-12d3-a456-426614174099' },
    { ...repository, workspaceUuid: '123e4567-e89b-12d3-a456-426614174099' },
    { ...repository, fullName: 'acme/other' },
  ] as const)('does not release for cached repository mismatch %#', async resolved => {
    const deps = dependencies();
    deps.findCachedRepository.mockResolvedValue({ status: 'available', repository: resolved });

    await expect(resolveBitbucketToken({} as CloudflareEnv, tokenParams(), deps)).resolves.toEqual({
      success: false,
      reason: 'repository_mismatch',
    });
    expect(deps.authorizationService.invalidateAuthorization).not.toHaveBeenCalled();
  });
});

describe('selectCachedBitbucketRepository', () => {
  const cachedTarget = {
    id: repositoryUuid,
    name: 'Widgets',
    full_name: 'acme/widgets',
    private: true,
    default_branch: 'main',
  };

  it('resolves the target repository even when the cache holds more than 500 repositories', () => {
    // Filler entries deliberately use non-UUID ids and are never validated: only
    // the matched target must be well-formed. A workspace this size previously
    // failed the whole-array `.max(500)` parse and returned temporarily_unavailable.
    const filler = Array.from({ length: 2091 }, (_, index) => ({
      id: `filler-${index}`,
      name: `repo-${index}`,
      full_name: `acme/repo-${index}`,
      private: false,
    }));

    expect(
      selectCachedBitbucketRepository([...filler, cachedTarget], {
        workspaceUuid,
        repositoryUuid,
      })
    ).toEqual({
      status: 'available',
      repository: {
        id: repositoryUuid,
        workspaceUuid,
        name: 'Widgets',
        fullName: 'acme/widgets',
        private: true,
        defaultBranch: 'main',
      },
    });
  });

  it('checks the cached entry count before selecting a repository', () => {
    const entries = Array.from({ length: BITBUCKET_MAX_REPOSITORY_ITEMS + 1 }, (_value, index) => ({
      id: `entry-${index}`,
      name: `entry-${index}`,
      full_name: `acme/entry-${index}`,
      private: false,
    }));

    expect(selectCachedBitbucketRepository(entries, { workspaceUuid, repositoryUuid })).toEqual({
      status: 'temporarily_unavailable',
    });
  });

  it('returns repository_not_found when the target repository is absent from the cache', () => {
    expect(selectCachedBitbucketRepository([], { workspaceUuid, repositoryUuid }).status).toBe(
      'repository_not_found'
    );
  });

  it('returns repository_not_found when the matched cache entry is malformed', () => {
    const malformed = [{ id: repositoryUuid, name: '', full_name: 'x', private: 'nope' }];
    expect(
      selectCachedBitbucketRepository(malformed, { workspaceUuid, repositoryUuid }).status
    ).toBe('repository_not_found');
  });

  it('returns temporarily_unavailable when the cached value is not an array', () => {
    expect(selectCachedBitbucketRepository(null, { workspaceUuid, repositoryUuid }).status).toBe(
      'temporarily_unavailable'
    );
  });
});

describe('Bitbucket runtime token resolver unified organization lookup', () => {
  const integrationId = '123e4567-e89b-12d3-a456-426614174033';
  const credentialId = '123e4567-e89b-12d3-a456-426614174034';
  const oauthCredentialId = '123e4567-e89b-12d3-a456-426614174045';
  const credentialVersion = 7;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const rsaEnv = {
    HYPERDRIVE: { connectionString: 'https://example.test/mock-runtime' },
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_KEY_ID: 'active',
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PUBLIC_KEY: Buffer.from(publicKeyPem).toString('base64'),
    BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: Buffer.from(privateKeyPem).toString('base64'),
  } as unknown as CloudflareEnv;

  function workspaceCredential(overrides: Record<string, unknown> = {}) {
    return {
      id: credentialId,
      platform_integration_id: integrationId,
      owned_by_organization_id: organizationId,
      platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
      integration_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
      token_encrypted: encryptKeyedEnvelope(
        'ATCT-runtime-token',
        BITBUCKET_WORKSPACE_ACCESS_TOKEN_ENVELOPE_SCHEME,
        { keyId: 'active', publicKeyPem },
        buildBitbucketWorkspaceAccessTokenAad({
          organizationId,
          integrationId,
          credentialId,
          credentialVersion,
        })
      ),
      expires_at: null,
      provider_credential_type: BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
      provider_resource_id: null,
      provider_base_url: null,
      authorized_by_user_id: null,
      provider_metadata: null,
      provider_scopes: ['account', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      provider_verified_at: '2026-06-24T09:00:00.000Z',
      credential_version: credentialVersion,
      last_validated_at: '2026-06-24T09:00:00.000Z',
      last_used_at: null,
      created_at: '2026-06-24T09:00:00.000Z',
      updated_at: '2026-06-24T09:00:00.000Z',
      ...overrides,
    };
  }

  function workspaceIntegrationRow(overrides: Record<string, unknown> = {}) {
    return {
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
      metadata: null,
      scopes: null,
      repositoryCount: 1,
      repository: {
        id: repositoryUuid,
        name: 'Widgets',
        full_name: 'acme/widgets',
        private: true,
        default_branch: 'main',
      },
      repositoriesSyncedAt: '2026-06-24T09:00:00.000Z',
      workspaceCredential: workspaceCredential(),
      oauthCredential: null,
      ...overrides,
    };
  }

  function oauthIntegrationRow() {
    const credentialIdValue = oauthCredentialId;
    const accessTokenEncrypted = encryptKeyedEnvelope(
      'oauth-runtime-token',
      BITBUCKET_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      { keyId: 'active', publicKeyPem },
      buildBitbucketOAuthCredentialAad({
        credentialId: credentialIdValue,
        integrationId,
        owner: { type: 'org', id: organizationId },
        authorizedByUserId: 'member-1',
        kind: 'access',
      })
    );
    return {
      integrationId,
      organizationId,
      ownedByUserId: null,
      platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
      integrationType: 'oauth',
      integrationStatus: 'active',
      installationId: workspaceUuid,
      accountId: workspaceUuid,
      accountLogin: 'acme',
      authInvalidAt: null,
      suspendedAt: null,
      createdByUserId: 'member-1',
      metadata: {
        state: 'active',
        workspace: { uuid: workspaceUuid, slug: 'acme', name: 'Acme' },
      },
      scopes: ['account', 'email', 'pullrequest', 'repository', 'repository:write', 'webhook'],
      repositoryCount: 1,
      repository: {
        id: repositoryUuid,
        name: 'Widgets',
        full_name: 'acme/widgets',
        private: true,
        default_branch: 'main',
      },
      repositoriesSyncedAt: '2026-06-24T09:00:00.000Z',
      workspaceCredential: null,
      oauthCredential: {
        id: credentialIdValue,
        platform_integration_id: integrationId,
        platform: BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
        authorized_by_user_id: 'member-1',
        provider_subject_id: 'member-1',
        provider_subject_login: 'member',
        provider_base_url: null,
        access_token_encrypted: accessTokenEncrypted,
        access_token_expires_at: '2099-01-01T00:00:00.000Z',
        refresh_token_encrypted: 'refresh-envelope',
        refresh_token_expires_at: '2099-01-01T00:00:00.000Z',
        oauth_client_secret_encrypted: null,
        credential_version: 1,
        revoked_at: null,
        revocation_reason: null,
        last_used_at: null,
        created_at: '2026-06-24T09:00:00.000Z',
        updated_at: '2026-06-24T09:00:00.000Z',
      },
    };
  }

  function resetDatabase(row?: Record<string, unknown>) {
    database.row = row;
    database.getWorkerDbCalls = 0;
    database.selects = 0;
    database.updates = 0;
  }

  it('builds one guarded organization lookup with optional cached repositories', () => {
    const db = getWorkerDb('https://example.test/query-builder');
    const withRepositories = buildOrgBitbucketRuntimeLookupQuery(db, {
      userId: 'member-1',
      organizationId,
      includeCachedRepositories: true,
      repositoryUuid,
    }).toSQL();
    expect(withRepositories.sql).toContain('left join "platform_access_token_credentials"');
    expect(withRepositories.sql).toContain(
      '"platform_access_token_credentials"."provider_resource_id" is null'
    );
    expect(withRepositories.sql).toContain('left join "platform_oauth_credentials"');
    expect(withRepositories.sql).toContain('"platform_integrations"."integration_type" <>');
    expect(withRepositories.sql).toContain('inner join "organizations"');
    expect(withRepositories.sql).toContain('"organizations"."deleted_at" is null');
    expect(withRepositories.sql).toContain('inner join "kilocode_users"');
    expect(withRepositories.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(withRepositories.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(withRepositories.sql).toContain('exists (select');
    expect(withRepositories.sql).toContain('"organization_memberships"');
    expect(withRepositories.sql).not.toContain('"kilocode_users"."is_admin"');
    expect(withRepositories.sql).not.toMatch(/select\s+"platform_integrations"\."repositories"/i);
    expect(withRepositories.sql).toContain('"platform_integrations"."repositories"');
    expect(withRepositories.sql).toContain('jsonb_array_length');
    expect(withRepositories.sql).toContain('jsonb_array_elements');
    expect(withRepositories.sql).toContain("jsonb_typeof(candidate) = 'object'");
    expect(withRepositories.sql).toContain("candidate->>'id' =");
    expect(withRepositories.sql).toContain('"platform_integrations"."repositories_synced_at"');
    expect(withRepositories.params).toContain(BITBUCKET_MAX_REPOSITORY_ITEMS);
    expect(withRepositories.params).toContain(repositoryUuid);

    const withoutRepositories = buildOrgBitbucketRuntimeLookupQuery(db, {
      userId: 'member-1',
      organizationId,
      includeCachedRepositories: false,
    }).toSQL();
    expect(withoutRepositories.sql).toContain('left join "platform_access_token_credentials"');
    expect(withoutRepositories.sql).toContain('left join "platform_oauth_credentials"');
    expect(withoutRepositories.sql).not.toContain('"platform_integrations"."repositories"');
    expect(withoutRepositories.sql).not.toContain(
      '"platform_integrations"."repositories_synced_at"'
    );
  });

  it('resolves a workspace access token with one SELECT and one fenced UPDATE', async () => {
    resetDatabase(workspaceIntegrationRow());
    await expect(resolveBitbucketToken(rsaEnv, tokenParams())).resolves.toEqual({
      success: true,
      token: 'ATCT-runtime-token',
    });
    expect(database.getWorkerDbCalls).toBe(1);
    expect(database.selects).toBe(1);
    expect(database.updates).toBe(1);
  });

  it('resolves an OAuth token with one SELECT and one fenced UPDATE', async () => {
    resetDatabase(oauthIntegrationRow());
    await expect(resolveBitbucketToken(rsaEnv, tokenParams())).resolves.toEqual({
      success: true,
      token: 'oauth-runtime-token',
    });
    expect(database.getWorkerDbCalls).toBe(1);
    expect(database.selects).toBe(1);
    expect(database.updates).toBe(1);
  });

  it('returns not_connected in one SELECT when no Bitbucket integration exists', async () => {
    resetDatabase(undefined);
    await expect(resolveBitbucketToken(rsaEnv, tokenParams())).resolves.toEqual({
      success: false,
      reason: 'not_connected',
    });
    expect(database.selects).toBe(1);
    expect(database.updates).toBe(0);
  });

  it('returns reconnect_required in one SELECT when a workspace integration lacks a credential', async () => {
    resetDatabase(workspaceIntegrationRow({ workspaceCredential: null }));
    await expect(resolveBitbucketToken(rsaEnv, tokenParams())).resolves.toEqual({
      success: false,
      reason: 'reconnect_required',
    });
    expect(database.selects).toBe(1);
    expect(database.updates).toBe(0);
  });

  it('rejects a non-UUID organization id before opening a database', async () => {
    resetDatabase(workspaceIntegrationRow());
    await expect(
      resolveBitbucketToken(rsaEnv, tokenParams({ orgId: 'not-a-uuid' }))
    ).resolves.toEqual({ success: false, reason: 'invalid_request' });
    expect(database.getWorkerDbCalls).toBe(0);
    expect(database.selects).toBe(0);
  });

  it('returns temporarily_unavailable without a database when HYPERDRIVE is missing', async () => {
    resetDatabase(workspaceIntegrationRow());
    await expect(resolveBitbucketToken({} as CloudflareEnv, tokenParams())).resolves.toEqual({
      success: false,
      reason: 'temporarily_unavailable',
    });
    expect(database.getWorkerDbCalls).toBe(0);
  });

  it.each([
    ['missing repositories', { repositoryCount: null }],
    ['invalid repositories_synced_at', { repositoriesSyncedAt: 'not-a-timestamp' }],
  ] as const)(
    'returns temporarily_unavailable from the same row when cached metadata is %s',
    async (_label, metadataOverrides) => {
      resetDatabase(workspaceIntegrationRow(metadataOverrides));
      await expect(resolveBitbucketToken(rsaEnv, tokenParams())).resolves.toEqual({
        success: false,
        reason: 'temporarily_unavailable',
      });
      expect(database.selects).toBe(1);
      expect(database.updates).toBe(1);
    }
  );
});

describe('parseCachedBitbucketRepository', () => {
  it('projects a valid cached entry to the API repository shape', () => {
    expect(
      parseCachedBitbucketRepository(
        {
          id: repositoryUuid,
          name: 'Widgets',
          full_name: 'acme/widgets',
          private: true,
          default_branch: 'main',
        },
        workspaceUuid
      )
    ).toEqual({
      status: 'available',
      repository: {
        id: repositoryUuid,
        workspaceUuid,
        name: 'Widgets',
        fullName: 'acme/widgets',
        private: true,
        defaultBranch: 'main',
      },
    });
  });

  it('returns repository_not_found for a missing or malformed entry', () => {
    expect(parseCachedBitbucketRepository(null, workspaceUuid)).toEqual({
      status: 'repository_not_found',
    });
    expect(
      parseCachedBitbucketRepository(
        { id: repositoryUuid, name: '', full_name: 'acme/widgets', private: true },
        workspaceUuid
      )
    ).toEqual({ status: 'repository_not_found' });
  });
});

describe('buildFindCachedBitbucketRepositoryQuery', () => {
  const db = getWorkerDb('https://example.test/query-builder');
  const integrationId = '123e4567-e89b-12d3-a456-426614174033';

  it('projects only the matching repository and metadata instead of the whole cache array', () => {
    const query = buildFindCachedBitbucketRepositoryQuery(db, {
      integrationId,
      organizationId,
      workspace: { uuid: workspaceUuid, slug: 'acme' },
      repositoryUuid,
    }).toSQL();

    expect(query.sql).not.toMatch(/select\s+"platform_integrations"\."repositories"/i);
    expect(query.sql).toContain('jsonb_array_length');
    expect(query.sql).toContain('jsonb_array_elements');
    expect(query.sql).toContain("jsonb_typeof(candidate) = 'object'");
    expect(query.sql).toContain("candidate->>'id' =");
    expect(query.sql).not.toContain('jsonb_path_query_first');
    expect(query.params).toContain(BITBUCKET_MAX_REPOSITORY_ITEMS);
    expect(query.params).toContain(repositoryUuid);
  });

  it('preserves the integration, organization, workspace and lifecycle predicates', () => {
    const query = buildFindCachedBitbucketRepositoryQuery(db, {
      integrationId,
      organizationId,
      workspace: { uuid: workspaceUuid, slug: 'acme' },
      repositoryUuid,
    }).toSQL();

    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"platform_integrations"."id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('"platform_integrations"."platform" =');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_integrations"."platform_account_id" =');
    expect(query.sql).toContain('"platform_integrations"."platform_account_login" =');
    expect(query.sql).toContain('limit');
    expect(query.params).toContain(integrationId);
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(workspaceUuid);
    expect(query.params).toContain('acme');
    expect(query.params).toContain('active');
  });
});
