import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getWorkerDb } from '@kilocode/db/client';
import { InstallationLookupService } from './installation-lookup-service.js';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

type InstallationRow = {
  id?: string;
  platform_installation_id: string;
  platform_account_login: string | null;
  github_app_type: 'standard' | 'lite' | null;
  owned_by_organization_id: string | null;
  owned_by_user_id?: string | null;
  integration_status?: string;
  repository_access?: string | null;
  repositories?: { full_name: string }[] | null;
  permissions?: Record<string, unknown> | null;
};

function createDb(rows: InstallationRow[], updatedRows = [{ id: 'integration-1' }]) {
  const query = {
    from: vi.fn(() => query),
    leftJoin: vi.fn(() => query),
    innerJoin: vi.fn(() => query),
    where: vi.fn(() => query),
    orderBy: vi.fn(() => query),
    limit: vi.fn((limit: number) => Promise.resolve(rows.slice(0, limit))),
    for: vi.fn(() => Promise.resolve(rows)),
    then: vi.fn((resolve: (value: InstallationRow[]) => unknown) => resolve(rows)),
  };
  const updateQuery = {
    set: vi.fn(() => updateQuery),
    where: vi.fn(() => updateQuery),
    returning: vi.fn(async () => updatedRows),
  };

  const db = {
    select: vi.fn(() => query),
    update: vi.fn(() => updateQuery),
    updateQuery,
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(db)),
  };
  return db;
}

function createService(rows: InstallationRow[]) {
  vi.mocked(getWorkerDb).mockReturnValue(createDb(rows) as never);
  return new InstallationLookupService({
    HYPERDRIVE: { connectionString: 'postgres://test' },
  } as CloudflareEnv);
}

describe('InstallationLookupService', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('returns the exact hosted workflow selection for checking additional live repositories', async () => {
    const orgId = '00000000-0000-4000-8000-000000000001';
    const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
    const row = {
      id: expectedIntegrationId,
      platform_installation_id: '100',
      platform_account_login: 'GitHubOrg',
      github_app_type: 'lite',
      owned_by_organization_id: orgId,
      owned_by_user_id: null,
      integration_status: 'active',
      repository_access: 'selected',
      repositories: [{ full_name: 'GitHubOrg/Primary' }, { full_name: 'GitHubOrg/Tools' }],
      permissions: null,
    } satisfies InstallationRow;
    const params = {
      userId: 'oauth/member',
      orgId,
      expectedIntegrationId,
      githubRepo: 'githuborg/primary',
    };

    await expect(createService([row]).findHostedWorkspaceInstallation(params)).resolves.toEqual({
      success: true,
      installationId: '100',
      accountLogin: 'GitHubOrg',
      githubAppType: 'lite',
      selectedRepositories: new Set(['githuborg/primary', 'githuborg/tools']),
    });
    await expect(
      createService([row]).findHostedWorkspaceInstallation({
        ...params,
        githubRepo: 'githuborg/stale',
      })
    ).resolves.toEqual({
      success: false,
      reason: 'repository_not_installed',
    });
    await expect(
      createService([
        { ...row, owned_by_organization_id: null, owned_by_user_id: params.userId },
      ]).findHostedWorkspaceInstallation(params)
    ).resolves.toEqual({
      success: false,
      reason: 'integration_mismatch',
    });
  });

  it('fails closed when multiple active personal installations match the requested owner', async () => {
    const service = createService([
      {
        platform_installation_id: '100',
        platform_account_login: 'old-owner',
        github_app_type: 'standard',
        owned_by_organization_id: null,
      },
      {
        platform_installation_id: '200',
        platform_account_login: 'other-owner',
        github_app_type: 'lite',
        owned_by_organization_id: null,
      },
    ]);

    const result = await service.findInstallationId({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'ambiguous_installation' });
  });

  it('returns stale authorized installations as login refresh candidates', async () => {
    const service = createService([
      {
        id: 'integration-1',
        platform_installation_id: '100',
        platform_account_login: 'pre-rename-owner',
        github_app_type: null,
        owned_by_organization_id: null,
      },
    ]) as unknown as {
      findRefreshCandidates(params: { githubRepo: string; userId: string }): Promise<unknown>;
    };

    const result = await service.findRefreshCandidates({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({
      success: true,
      candidates: [
        {
          integrationId: 'integration-1',
          installationId: '100',
          accountLogin: 'pre-rename-owner',
          githubAppType: 'standard',
        },
      ],
    });
  });

  it('reports when refreshed account login metadata is persisted', async () => {
    const db = createDb([
      {
        platform_installation_id: '100',
        platform_account_login: 'old-owner',
        github_app_type: 'standard',
        owned_by_organization_id: null,
      },
    ]);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const service = new InstallationLookupService({
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as CloudflareEnv);

    const wasUpdated = await service.updateAccountLogin('integration-1', 'renamed-owner');

    expect(wasUpdated).toBe(true);
    expect(db.updateQuery.set).toHaveBeenCalledWith(
      expect.objectContaining({ platform_account_login: 'renamed-owner' })
    );
    expect(db.updateQuery.where).toHaveBeenCalled();
  });

  it('reports when refreshed account login metadata no longer has a target row', async () => {
    const db = createDb([], []);
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    const service = new InstallationLookupService({
      HYPERDRIVE: { connectionString: 'postgres://test' },
    } as CloudflareEnv);

    const wasUpdated = await service.updateAccountLogin('integration-1', 'renamed-owner');

    expect(wasUpdated).toBe(false);
    expect(db.updateQuery.returning).not.toHaveBeenCalled();
  });

  it('resolves an exact-login integration using the legacy standard app type', async () => {
    const service = createService([
      {
        platform_installation_id: '100',
        platform_account_login: 'renamed-owner',
        github_app_type: null,
        owned_by_organization_id: null,
      },
    ]);

    const result = await service.findInstallationId({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({
      success: true,
      installationId: '100',
      accountLogin: 'renamed-owner',
      githubAppType: 'standard',
    });
  });

  it('rejects selected repository metadata for a different owner', async () => {
    const service = createService([
      {
        platform_installation_id: '100',
        platform_account_login: 'renamed-owner',
        github_app_type: 'standard',
        owned_by_organization_id: null,
        repository_access: 'selected',
        repositories: [{ full_name: 'other-owner/repository' }],
        permissions: { contents: 'write', pull_requests: 'write' },
      },
    ]);

    const result = await service.findManagedInstallationForRepo({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'repository_not_installed' });
  });

  it('fails closed when organization and personal installations both match the requested owner', async () => {
    const service = createService([
      {
        platform_installation_id: 'org-installation',
        platform_account_login: 'organization-owner',
        github_app_type: 'standard',
        owned_by_organization_id: '00000000-0000-4000-8000-000000000001',
      },
      {
        platform_installation_id: 'personal-installation',
        platform_account_login: 'personal-owner',
        github_app_type: 'lite',
        owned_by_organization_id: null,
      },
    ]);

    const result = await service.findInstallationId({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
      orgId: '00000000-0000-4000-8000-000000000001',
    });

    expect(result).toEqual({ success: false, reason: 'ambiguous_installation' });
  });

  it('fails closed when multiple active organization installations match the requested owner', async () => {
    const service = createService([
      {
        platform_installation_id: 'org-installation-1',
        platform_account_login: 'organization-owner',
        github_app_type: 'standard',
        owned_by_organization_id: '00000000-0000-4000-8000-000000000001',
      },
      {
        platform_installation_id: 'org-installation-2',
        platform_account_login: 'organization-owner',
        github_app_type: 'standard',
        owned_by_organization_id: '00000000-0000-4000-8000-000000000001',
      },
    ]);

    const result = await service.findInstallationId({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
      orgId: '00000000-0000-4000-8000-000000000001',
    });

    expect(result).toEqual({ success: false, reason: 'ambiguous_installation' });
  });

  it('resolves the exact active organization integration with repository access', async () => {
    const integrationId = '00000000-0000-4000-8000-000000000002';
    const orgId = '00000000-0000-4000-8000-000000000001';
    const service = createService([
      {
        id: integrationId,
        platform_installation_id: '100',
        platform_account_login: 'renamed-owner',
        github_app_type: 'standard',
        integration_status: 'active',
        owned_by_organization_id: orgId,
        owned_by_user_id: null,
        repository_access: 'selected',
        repositories: [{ full_name: 'renamed-owner/repository' }],
        permissions: { contents: 'write', pull_requests: 'write' },
      },
    ]);

    await expect(
      service.findManagedInstallationForRepo({
        githubRepo: 'renamed-owner/repository',
        userId: 'user-1',
        orgId,
        expectedIntegrationId: integrationId,
      })
    ).resolves.toEqual({
      success: true,
      installationId: '100',
      accountLogin: 'renamed-owner',
      githubAppType: 'standard',
      repoName: 'repository',
      integrationId,
      permissions: { contents: 'write', pull_requests: 'write' },
      ownedByOrganizationId: orgId,
    });
  });

  it('reports a personal managed installation without an owner organization', async () => {
    const service = createService([
      {
        platform_installation_id: '100',
        platform_account_login: 'renamed-owner',
        github_app_type: 'standard',
        owned_by_organization_id: null,
        owned_by_user_id: 'user-1',
        repository_access: 'all',
        repositories: null,
        permissions: { contents: 'write', pull_requests: 'write' },
      },
    ]);

    await expect(
      service.findManagedInstallationForRepo({
        githubRepo: 'renamed-owner/repository',
        userId: 'user-1',
      })
    ).resolves.toEqual({
      success: true,
      installationId: '100',
      accountLogin: 'renamed-owner',
      githubAppType: 'standard',
      repoName: 'repository',
      permissions: { contents: 'write', pull_requests: 'write' },
      ownedByOrganizationId: null,
    });
  });

  it.each<[string, Partial<InstallationRow>]>([
    ['wrong organization', { owned_by_organization_id: '00000000-0000-4000-8000-000000000099' }],
    ['personal row', { owned_by_organization_id: null, owned_by_user_id: 'user-1' }],
    ['suspended row', { integration_status: 'suspended' }],
    ['repository owner mismatch', { platform_account_login: 'other-owner' }],
    [
      'selected repository mismatch',
      { repositories: [{ full_name: 'renamed-owner/other-repository' }] },
    ],
  ])('rejects an expected integration with %s', async (_reason, override) => {
    const integrationId = '00000000-0000-4000-8000-000000000002';
    const orgId = '00000000-0000-4000-8000-000000000001';
    const service = createService([
      {
        id: integrationId,
        platform_installation_id: '100',
        platform_account_login: 'renamed-owner',
        github_app_type: 'standard',
        integration_status: 'active',
        owned_by_organization_id: orgId,
        owned_by_user_id: null,
        repository_access: 'selected',
        repositories: [{ full_name: 'renamed-owner/repository' }],
        permissions: null,
        ...override,
      },
    ]);

    await expect(
      service.findManagedInstallationForRepo({
        githubRepo: 'renamed-owner/repository',
        userId: 'user-1',
        orgId,
        expectedIntegrationId: integrationId,
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
  });

  it('keeps an unowned expected integration fail-closed without an organization', async () => {
    const service = createService([]);

    await expect(
      service.findManagedInstallationForRepo({
        githubRepo: 'renamed-owner/repository',
        userId: 'user-1',
        expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
    expect(getWorkerDb).toHaveBeenCalledOnce();
  });

  it('returns integration_mismatch when the expected row is not visible to the fenced query', async () => {
    const service = createService([]);

    await expect(
      service.findManagedInstallationForRepo({
        githubRepo: 'renamed-owner/repository',
        userId: 'user-1',
        orgId: '00000000-0000-4000-8000-000000000001',
        expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
  });

  it.each(['owner/repository/extra', 'owner/', '/repository', 'owner//repository', 'owner'])(
    'rejects invalid repository path %s before querying integrations',
    async githubRepo => {
      const service = createService([]);

      const result = await service.findInstallationId({ githubRepo, userId: 'user-1' });

      expect(result).toEqual({ success: false, reason: 'invalid_repo_format' });
      expect(getWorkerDb).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['an empty owner', { userId: '' }],
    ['a malformed organization', { userId: 'user-1', orgId: 'org-1' }],
  ])('rejects an integration lookup for %s without querying', async (_label, owner) => {
    const service = createService([
      {
        platform_installation_id: '100',
        platform_account_login: 'owner',
        github_app_type: 'standard',
        owned_by_organization_id: null,
      },
    ]);

    await expect(
      service.findActiveAssociationById('00000000-0000-4000-8000-000000000002', owner)
    ).resolves.toEqual({ success: false });
    expect(getWorkerDb).not.toHaveBeenCalled();
  });

  it('excludes auth-invalid associations unless the call is an authorized recovery', async () => {
    const dialect = new PgDialect();
    const conditions: SQL[] = [];
    const query = {
      from: vi.fn(() => query),
      leftJoin: vi.fn(() => query),
      where: vi.fn((condition: SQL) => {
        conditions.push(condition);
        return query;
      }),
      limit: vi.fn(async () => [{ id: 'integration-1' }]),
    };
    const db = { select: vi.fn(() => query) };
    const service = new InstallationLookupService(
      { HYPERDRIVE: { connectionString: 'test-connection' } } as CloudflareEnv,
      db as never
    );

    await service.assertActiveAssociationForInstallation('100', 'standard');
    await service.assertActiveAssociationForInstallation('100', 'standard', undefined, true);

    expect(conditions).toHaveLength(2);
    const activeSql = dialect.sqlToQuery(conditions[0]).sql;
    expect(activeSql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(activeSql).toContain('"github_app_installations"."auth_invalid_at" is null');

    const recoverySql = dialect.sqlToQuery(conditions[1]).sql;
    expect(recoverySql).not.toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(recoverySql).not.toContain('"github_app_installations"."auth_invalid_at" is null');
  });
});
