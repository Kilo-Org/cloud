import { describe, expect, it, vi } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { BitbucketApiError, type BitbucketRepository } from './bitbucket-api.js';
import {
  buildFindCachedBitbucketRepositoryQuery,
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
  const db = getWorkerDb('postgres://query-builder');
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
