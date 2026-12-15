import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type { Owner } from '@/lib/integrations/core/types';

// Define mock functions at module level with proper typing
const mockGetIntegrationForOrganization =
  jest.fn<(organizationId: string, platform: string) => Promise<PlatformIntegration | null>>();
const mockGetIntegrationForOwner =
  jest.fn<(owner: Owner, platform: string) => Promise<PlatformIntegration | null>>();
const mockGetPrimaryGitHubIntegrationForOrganization =
  jest.fn<(organizationId: string) => Promise<PlatformIntegration | null>>();
const mockUpdateRepositoriesForIntegration =
  jest.fn<(integrationId: string, repositories: unknown[]) => Promise<void>>();
const mockGetIntegrationsByOrganization =
  jest.fn<(organizationId: string, platform: string) => Promise<PlatformIntegration[]>>();
const mockFetchGitHubRepositories =
  jest.fn<
    (installationId: string, appType: string, expectedIntegrationId?: string) => Promise<unknown[]>
  >();
const mockGenerateGitHubInstallationToken =
  jest.fn<(installationId: string, appType: string) => Promise<{ token: string }>>();
const mockCheckExistingFork =
  jest.fn<
    (
      installationId: string,
      accountLogin: string,
      sourceOwner: string,
      sourceRepoName: string
    ) => Promise<{ exists: boolean; fullName: string | null }>
  >();

// Wire up the mocks
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: mockGetIntegrationForOrganization,
  getIntegrationForOwner: mockGetIntegrationForOwner,
  getPrimaryGitHubIntegrationForOrganization: mockGetPrimaryGitHubIntegrationForOrganization,
  getIntegrationsByOrganization: mockGetIntegrationsByOrganization,
  updateRepositoriesForIntegration: mockUpdateRepositoriesForIntegration,
}));

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchGitHubRepositories: mockFetchGitHubRepositories,
  generateGitHubInstallationToken: mockGenerateGitHubInstallationToken,
  checkExistingFork: mockCheckExistingFork,
}));

jest.mock('@/components/cloud-agent/demo-config', () => ({
  DEMO_SOURCE_OWNER: 'demo-owner',
  DEMO_SOURCE_REPO_NAME: 'demo-repo',
}));

const cachedRepositories = [{ id: 1, name: 'repo', full_name: 'org/repo', private: false }];

// Loads the helper and the budget module from one module registry.
async function loadWithBudget() {
  const helpers = await import('./github-integration-helpers');
  const budget = await import('@/lib/integrations/platforms/github/listing-budget');
  return { ...helpers, ...budget };
}

const buildIntegration = (overrides: Partial<PlatformIntegration> = {}): PlatformIntegration =>
  ({
    id: 'integration-1',
    platform: 'github',
    integration_status: 'active',
    suspended_at: null,
    auth_invalid_at: null,
    platform_installation_id: 'installation-1',
    github_app_type: 'standard',
    repositories: cachedRepositories,
    repositories_synced_at: '2024-01-01T00:00:00Z',
    ...overrides,
  }) as PlatformIntegration;

describe('github-integration-helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  describe('fetchGitHubRepositoriesForUser', () => {
    it('returns cached repositories for an active integration', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration());

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([
        {
          id: 1,
          name: 'repo',
          fullName: 'org/repo',
          private: false,
          platformIntegrationId: 'integration-1',
          platformAccountLogin: undefined,
          githubAppType: 'standard',
        },
      ]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('returns a synced empty list as the connected-empty snapshot', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration({ repositories: [] }));

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('returns integrationInstalled false when no integration exists', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(null);

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
    });

    it('refuses a custom GitHub App integration as not configured for built-in listings', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ github_app_type: 'custom', github_connection_role: 'agent_only' })
      );

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result).toMatchObject({
        integrationInstalled: false,
        repositories: [],
        unavailableReason: 'not_configured',
      });
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('returns no repositories when the integration is suspended', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
          suspended_by: 'someone',
        })
      );

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
      expect(result.errorMessage).toBe('GitHub integration is suspended');
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('returns no repositories when suspended_at is set even if status is active', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ suspended_at: '2026-06-25 18:00:00+00' })
      );

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('does not refresh repositories for a suspended integration even with forceRefresh', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ integration_status: 'suspended' })
      );

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123', true);

      expect(result.integrationInstalled).toBe(false);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('does not return cached repositories for a locally disconnected integration', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({
          github_disconnected_at: '2026-09-04T00:00:00.000Z',
          integration_status: 'suspended',
          suspended_at: '2026-09-04T00:00:00.000Z',
        })
      );

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123');

      expect(result).toMatchObject({
        integrationInstalled: false,
        repositories: [],
        errorMessage: 'GitHub integration is disconnected',
      });
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('fetches fresh repositories when forceRefresh is true', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration());
      mockFetchGitHubRepositories.mockResolvedValue([
        { id: 2, name: 'fresh', full_name: 'org/fresh', private: true },
      ]);

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');
      const result = await fetchGitHubRepositoriesForUser('user-123', true);

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([
        {
          id: 2,
          name: 'fresh',
          fullName: 'org/fresh',
          private: true,
          platformIntegrationId: 'integration-1',
          platformAccountLogin: undefined,
          githubAppType: 'standard',
        },
      ]);
      expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-1', [
        { id: 2, name: 'fresh', full_name: 'org/fresh', private: true },
      ]);
    });
    it('answers a listing past the pagination budget as PAYLOAD_TOO_LARGE', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration());

      const {
        fetchGitHubRepositoriesForUser,
        GITHUB_LISTING_BUDGET_MESSAGE,
        GitHubListingBudgetExceededError,
      } = await loadWithBudget();
      mockFetchGitHubRepositories.mockRejectedValue(
        new GitHubListingBudgetExceededError(
          'GitHub pagination limit exceeded: repository listing returned more than 100 pages'
        )
      );

      await expect(fetchGitHubRepositoriesForUser('user-123', true)).rejects.toMatchObject({
        code: 'PAYLOAD_TOO_LARGE',
        message: GITHUB_LISTING_BUDGET_MESSAGE,
        cause: expect.any(GitHubListingBudgetExceededError),
      });
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('keeps the retryable generic error for a non-budget provider failure', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration());
      mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

      const { fetchGitHubRepositoriesForUser } = await import('./github-integration-helpers');

      await expect(fetchGitHubRepositoriesForUser('user-123', true)).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch GitHub repositories',
      });
    });
  });

  describe('fetchAllGitHubRepositoriesForOrganization', () => {
    it('filters custom GitHub Apps before aggregating built-in repository listings', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'custom-integration',
          github_connection_role: 'agent_only',
          github_app_type: 'custom',
          repositories: [{ id: 2, name: 'secret', full_name: 'org/secret', private: true }],
        }),
        buildIntegration({
          id: 'built-in-integration',
          repositories: [{ id: 1, name: 'repo', full_name: 'org/repo', private: false }],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result).toMatchObject({
        integrationInstalled: true,
        repositories: [
          expect.objectContaining({
            fullName: 'org/repo',
            platformIntegrationId: 'built-in-integration',
          }),
        ],
      });
      expect(result.partial).toBeUndefined();
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('treats a custom-only organization as having no built-in GitHub connection', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'custom-integration',
          github_connection_role: 'agent_only',
          github_app_type: 'custom',
          repositories: [{ id: 2, name: 'secret', full_name: 'org/secret', private: true }],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result).toMatchObject({
        integrationInstalled: false,
        repositories: [],
        errorMessage: 'No GitHub integration found for this organization',
      });
      expect(result.partial).toBeUndefined();
    });

    it('excludes custom GitHub Apps from delegated Code Review repository listings', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'workflow-integration',
          github_connection_role: 'workflow',
          github_app_type: 'standard',
          repositories: [{ id: 1, name: 'repo', full_name: 'org/repo', private: false }],
        }),
        buildIntegration({
          id: 'custom-integration',
          platform_installation_id: 'custom-installation',
          github_connection_role: 'agent_only',
          github_app_type: 'custom',
          repositories: [{ id: 2, name: 'secret', full_name: 'org/secret', private: true }],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization(
        'org-123',
        false,
        'code_review'
      );

      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'org/repo',
          platformIntegrationId: 'workflow-integration',
        }),
      ]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('returns cached repositories for an active integration', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([buildIntegration()]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([
        {
          id: 1,
          name: 'repo',
          fullName: 'org/repo',
          private: false,
          platformIntegrationId: 'integration-1',
          platformAccountLogin: undefined,
          githubAppType: 'standard',
        },
      ]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('returns a synced empty list as the connected-empty snapshot', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([buildIntegration({ repositories: [] })]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('preserves installation provenance across multiple GitHub organizations', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          platform_account_login: 'acme-core',
          repositories: [{ id: 1, name: 'api', full_name: 'acme-core/api', private: true }],
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          platform_account_login: 'acme-security',
          repositories: [
            { id: 2, name: 'scanner', full_name: 'acme-security/scanner', private: true },
          ],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
          platformAccountLogin: 'acme-core',
        }),
        expect.objectContaining({
          fullName: 'acme-security/scanner',
          platformIntegrationId: 'integration-2',
          platformAccountLogin: 'acme-security',
        }),
      ]);
    });

    it('preserves both association choices when two installations expose one repository', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          platform_account_login: 'acme-core',
          repositories: [
            { id: 1, name: 'api', full_name: 'acme-core/api', private: true },
            { id: 2, name: 'shared', full_name: 'acme-core/shared', private: false },
          ],
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          platform_account_login: 'acme-labs',
          repositories: [
            { id: 3, name: 'scanner', full_name: 'acme-labs/scanner', private: true },
            { id: 2, name: 'shared', full_name: 'acme-core/shared', private: false },
          ],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
        }),
        expect.objectContaining({
          fullName: 'acme-core/shared',
          platformIntegrationId: 'integration-1',
        }),
        expect.objectContaining({
          fullName: 'acme-labs/scanner',
          platformIntegrationId: 'integration-2',
        }),
        expect.objectContaining({
          fullName: 'acme-core/shared',
          platformIntegrationId: 'integration-2',
        }),
      ]);
    });

    it('drops exact duplicate entries within a single installation without touching cross-installation duplicates', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          platform_account_login: 'acme-core',
          repositories: [
            { id: 1, name: 'api', full_name: 'acme-core/api', private: true },
            // Duplicate entry within the same installation's own cached list
            // (for example, a corrupted or duplicated cache) should collapse.
            { id: 1, name: 'api', full_name: 'acme-core/api', private: true },
            { id: 2, name: 'shared', full_name: 'acme-core/shared', private: false },
          ],
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          platform_account_login: 'acme-labs',
          repositories: [
            // Same repository as integration-1's "shared" repo, granted through
            // a different installation: this association is kept, not deduped.
            { id: 2, name: 'shared', full_name: 'acme-core/shared', private: false },
          ],
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.repositories).toEqual([
        expect.objectContaining({
          id: 1,
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
        }),
        expect.objectContaining({
          id: 2,
          fullName: 'acme-core/shared',
          platformIntegrationId: 'integration-1',
        }),
        expect.objectContaining({
          id: 2,
          fullName: 'acme-core/shared',
          platformIntegrationId: 'integration-2',
        }),
      ]);
    });

    it('returns repositories from healthy installations when a sibling fetch fails', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          repositories: [{ id: 1, name: 'api', full_name: 'acme-core/api', private: true }],
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          repositories: null,
        }),
      ]);
      mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.partial).toBe(true);
      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
        }),
      ]);
    });

    it('reports the suspended reason when a suspended installation is the only one', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
          suspended_by: 'github_deleted',
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result).toEqual({
        integrationInstalled: false,
        repositories: [],
        syncedAt: null,
        errorMessage: 'GitHub integration is suspended',
        unavailableReason: 'suspended',
      });
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('reports the reauthorization reason when every installation is auth-invalid', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({ auth_invalid_at: '2026-06-25 18:00:00+00' }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          auth_invalid_at: '2026-06-25 18:00:00+00',
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result).toMatchObject({
        integrationInstalled: false,
        errorMessage: 'GitHub integration requires reauthorization',
        unavailableReason: 'reauth_required',
      });
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('reports only the reachable repositories and flags the list as partial when an installation is suspended', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          repositories: [{ id: 1, name: 'api', full_name: 'acme-core/api', private: true }],
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
        }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.partial).toBe(true);
      expect(result.unavailableReason).toBeUndefined();
      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
        }),
      ]);
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('keeps the retry affordance when a rejected read sits beside an unusable installation', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          repositories: null,
        }),
      ]);
      mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.unavailableReason).toBe('suspended');
      // The sibling's read can clear on retry, so the list is not settled.
      expect(result.partial).toBe(true);
    });

    it('treats an installation without a platform installation id as unavailable', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({ platform_installation_id: null }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result).toEqual({
        integrationInstalled: false,
        repositories: [],
        syncedAt: null,
        errorMessage: 'GitHub integration is not properly configured',
        unavailableReason: 'not_configured',
      });
      expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    });

    it('reports configured repositories from one installation while another lacks an installation id', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          repositories: [{ id: 1, name: 'api', full_name: 'acme-core/api', private: true }],
        }),
        buildIntegration({ id: 'integration-2', platform_installation_id: null }),
      ]);

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');
      const result = await fetchAllGitHubRepositoriesForOrganization('org-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.partial).toBe(true);
      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme-core/api',
          platformIntegrationId: 'integration-1',
        }),
      ]);
    });

    it('fails when no installation can provide repositories', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({ repositories: null }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          repositories: null,
        }),
      ]);
      mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

      const { fetchAllGitHubRepositoriesForOrganization } =
        await import('./github-integration-helpers');

      await expect(fetchAllGitHubRepositoriesForOrganization('org-123')).rejects.toThrow(
        'Failed to fetch GitHub repositories'
      );
    });

    it('answers an oversized listing as PAYLOAD_TOO_LARGE when every installation exceeds the budget', async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({ id: 'integration-1', repositories: null }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          repositories: null,
        }),
      ]);

      const {
        fetchAllGitHubRepositoriesForOrganization,
        GITHUB_LISTING_BUDGET_MESSAGE,
        GitHubListingBudgetExceededError,
      } = await loadWithBudget();
      mockFetchGitHubRepositories.mockRejectedValue(
        new GitHubListingBudgetExceededError(
          'GitHub pagination limit exceeded: repository listing returned more than 100 pages'
        )
      );

      await expect(fetchAllGitHubRepositoriesForOrganization('org-123')).rejects.toMatchObject({
        code: 'PAYLOAD_TOO_LARGE',
        message: GITHUB_LISTING_BUDGET_MESSAGE,
      });
    });

    it("keeps the healthy installations' repositories when only one exceeds the budget", async () => {
      mockGetIntegrationsByOrganization.mockResolvedValue([
        buildIntegration({
          id: 'integration-1',
          platform_installation_id: 'installation-1',
          repositories: null,
        }),
        buildIntegration({
          id: 'integration-2',
          platform_installation_id: 'installation-2',
          repositories: null,
        }),
      ]);
      const { fetchAllGitHubRepositoriesForOrganization, GitHubListingBudgetExceededError } =
        await loadWithBudget();
      mockFetchGitHubRepositories.mockImplementation(
        jest.fn<(installationId: string) => Promise<unknown[]>>(installationId =>
          installationId === 'installation-1'
            ? Promise.reject(
                new GitHubListingBudgetExceededError(
                  'GitHub pagination limit exceeded: repository listing returned more than 100 pages'
                )
              )
            : Promise.resolve([{ id: 3, name: 'ok', full_name: 'acme/ok', private: false }])
        )
      );

      const result = await fetchAllGitHubRepositoriesForOrganization('org-123', true);

      expect(result.integrationInstalled).toBe(true);
      expect(result.partial).toBe(true);
      expect(result.repositories).toEqual([
        expect.objectContaining({
          fullName: 'acme/ok',
          platformIntegrationId: 'integration-2',
        }),
      ]);
    });
  });
});
