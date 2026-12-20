import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type * as GitLabAdapter from '@/lib/integrations/platforms/gitlab/adapter';
import type { Owner } from '@/lib/integrations/core/types';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';
import { buildGitLabCloneUrl } from './gitlab-integration-helpers';

// Define mock functions at module level with proper typing
const mockGetGitLabIntegration = jest.fn<(owner: Owner) => Promise<PlatformIntegration | null>>();
const mockGetValidGitLabToken =
  jest.fn<
    (
      integration: PlatformIntegration,
      actor: { userId: string; organizationId?: string }
    ) => Promise<string>
  >();
const mockGetIntegrationForOrganization =
  jest.fn<(organizationId: string, platform: string) => Promise<PlatformIntegration | null>>();
const mockGetIntegrationForOwner =
  jest.fn<(owner: Owner, platform: string) => Promise<PlatformIntegration | null>>();
const mockUpdateRepositoriesForIntegration =
  jest.fn<(integrationId: string, repositories: unknown[]) => Promise<void>>();
const mockFetchGitLabProjects =
  jest.fn<(accessToken: string, instanceUrl: string) => Promise<unknown[]>>();
const mockLogExceptInTest = jest.fn<(message: string) => void>();

// Wire up the mocks
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: mockLogExceptInTest,
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getGitLabIntegration: mockGetGitLabIntegration,
  getValidGitLabToken: mockGetValidGitLabToken,
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: mockGetIntegrationForOrganization,
  getIntegrationForOwner: mockGetIntegrationForOwner,
  updateRepositoriesForIntegration: mockUpdateRepositoriesForIntegration,
}));

jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<typeof GitLabAdapter>('@/lib/integrations/platforms/gitlab/adapter'),
  fetchGitLabProjects: mockFetchGitLabProjects,
}));

describe('gitlab-integration-helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  /**
   * A stored connection that may answer: active, unsuspended, and with no
   * credential marker. Each test overrides the columns that make it unhealthy
   * or the snapshot it answers from.
   */
  const buildGitLabIntegration = (
    overrides: Partial<PlatformIntegration> = {}
  ): PlatformIntegration =>
    ({
      id: 'integration-1',
      platform: 'gitlab',
      integration_status: INTEGRATION_STATUS.ACTIVE,
      suspended_at: null,
      auth_invalid_at: null,
      auth_invalid_reason: null,
      github_disconnected_at: null,
      metadata: {},
      repositories: [{ id: 1, name: 'project', full_name: 'group/project', private: false }],
      repositories_synced_at: '2024-01-01T00:00:00Z',
      ...overrides,
    }) as PlatformIntegration;

  describe('buildGitLabCloneUrl', () => {
    it('should build URL for simple project path', () => {
      const result = buildGitLabCloneUrl('group/project');
      expect(result).toBe('https://gitlab.com/group/project.git');
    });

    it('should build URL for nested project path', () => {
      const result = buildGitLabCloneUrl('group/subgroup/project');
      expect(result).toBe('https://gitlab.com/group/subgroup/project.git');
    });

    it('should build URL for deeply nested project path', () => {
      const result = buildGitLabCloneUrl('org/team/subteam/project');
      expect(result).toBe('https://gitlab.com/org/team/subteam/project.git');
    });

    it('should use custom instance URL when provided', () => {
      const result = buildGitLabCloneUrl('group/project', 'https://gitlab.example.com');
      expect(result).toBe('https://gitlab.example.com/group/project.git');
    });

    it('should handle custom instance URL with trailing slash', () => {
      const result = buildGitLabCloneUrl('group/project', 'https://gitlab.example.com/');
      expect(result).toBe('https://gitlab.example.com/group/project.git');
    });

    it('should handle project path with leading slash', () => {
      const result = buildGitLabCloneUrl('/group/project');
      expect(result).toBe('https://gitlab.com/group/project.git');
    });

    it('should handle project path with trailing slash', () => {
      const result = buildGitLabCloneUrl('group/project/');
      expect(result).toBe('https://gitlab.com/group/project.git');
    });

    it('should handle project path with both leading and trailing slashes', () => {
      const result = buildGitLabCloneUrl('/group/project/');
      expect(result).toBe('https://gitlab.com/group/project.git');
    });

    it('should use default gitlab.com when instanceUrl is not provided', () => {
      const result = buildGitLabCloneUrl('mygroup/myproject');
      expect(result).toBe('https://gitlab.com/mygroup/myproject.git');
    });
  });

  describe('connection-based GitLab helpers', () => {
    it('loads organization and user connections through their owner-scoped lookups', async () => {
      const organization = buildGitLabIntegration({ id: 'org-integration' });
      const user = buildGitLabIntegration({ id: 'user-integration' });
      mockGetIntegrationForOrganization.mockResolvedValue(organization);
      mockGetGitLabIntegration.mockResolvedValue(user);

      const { loadGitLabIntegrationForOrganization, loadGitLabIntegrationForUser } =
        await import('./gitlab-integration-helpers');

      await expect(loadGitLabIntegrationForOrganization('org-123')).resolves.toBe(organization);
      await expect(loadGitLabIntegrationForUser('user-123')).resolves.toBe(user);
      expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith('org-123', 'gitlab');
      expect(mockGetGitLabIntegration).toHaveBeenCalledWith({ type: 'user', id: 'user-123' });
    });

    it('validates a never-synced loaded connection and persists fetched repositories with its actor credential', async () => {
      const integration = buildGitLabIntegration({
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
        repositories: [],
        repositories_synced_at: null,
      });
      const fetched = [
        { id: 7, name: 'Project', full_name: 'Org/Subgroup/Project', private: false },
      ];
      mockGetValidGitLabToken.mockResolvedValue('actor-token');
      mockFetchGitLabProjects.mockResolvedValue(fetched);

      const { validateGitLabRepoAccessForIntegration } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForIntegration(
        integration,
        { userId: 'actor-1', organizationId: 'org-1' },
        'org/subgroup/project'
      );

      expect(result).toBe(true);
      expect(mockGetValidGitLabToken).toHaveBeenCalledWith(integration, {
        userId: 'actor-1',
        organizationId: 'org-1',
      });
      expect(mockFetchGitLabProjects).toHaveBeenCalledWith(
        'actor-token',
        'https://gitlab.example.com'
      );
      expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-1', fetched);
    });

    it('reports organization-scoped validation failures through the classified repository error', async () => {
      const integration = buildGitLabIntegration({
        repositories: [],
        repositories_synced_at: null,
      });
      const { GitLabProjectsFetchError } =
        await import('@/lib/integrations/platforms/gitlab/adapter');
      mockGetValidGitLabToken.mockResolvedValue('actor-token');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabProjectsFetchError(429, 'GitLab projects fetch failed: 429')
      );

      const { validateGitLabRepoAccessForIntegration } =
        await import('./gitlab-integration-helpers');

      await expect(
        validateGitLabRepoAccessForIntegration(
          integration,
          { userId: 'actor-1', organizationId: 'org-1' },
          'org/project'
        )
      ).rejects.toMatchObject({
        name: 'GitLabRepositoriesFetchError',
        failure: { kind: 'gitlab_status', gitlabStatus: 429 },
      });
      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(JSON.parse(jest.mocked(mockLogExceptInTest).mock.calls[0]![0])).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'gitlab_status',
        gitlabStatus: 429,
        retryable: true,
      });
    });

    it('propagates personal validation failures without organization failure reporting', async () => {
      const integration = buildGitLabIntegration({
        repositories: [],
        repositories_synced_at: null,
      });
      mockGetValidGitLabToken.mockResolvedValue('actor-token');
      mockFetchGitLabProjects.mockRejectedValue(new Error('socket hang up'));

      const { validateGitLabRepoAccessForIntegration } =
        await import('./gitlab-integration-helpers');

      await expect(
        validateGitLabRepoAccessForIntegration(integration, { userId: 'user-1' }, 'group/project')
      ).rejects.toThrow('socket hang up');
      expect(mockLogExceptInTest).not.toHaveBeenCalled();
    });

    it('keeps missing and unhealthy connections unavailable without fetching repositories', async () => {
      const unhealthy = buildGitLabIntegration({
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        suspended_at: '2026-06-25 18:00:00+00',
        repositories: [{ id: 1, name: 'project', full_name: 'group/project', private: false }],
      });

      const { getGitLabInstanceUrlFromIntegration, validateGitLabRepoAccessForIntegration } =
        await import('./gitlab-integration-helpers');

      expect(getGitLabInstanceUrlFromIntegration(null)).toBe('https://gitlab.com');
      await expect(
        validateGitLabRepoAccessForIntegration(null, { userId: 'user-1' }, 'group/project')
      ).resolves.toBe(false);
      await expect(
        validateGitLabRepoAccessForIntegration(unhealthy, { userId: 'user-1' }, 'group/project')
      ).resolves.toBe(false);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
    });

    it('resolves tokens and instance URLs from a loaded connection', async () => {
      const integration = buildGitLabIntegration({
        metadata: { gitlab_instance_url: 'https://gitlab.example.com' },
      });
      mockGetValidGitLabToken.mockResolvedValue('loaded-token');

      const { getGitLabInstanceUrlFromIntegration, getGitLabTokenForIntegration } =
        await import('./gitlab-integration-helpers');

      await expect(getGitLabTokenForIntegration(integration, { userId: 'actor-1' })).resolves.toBe(
        'loaded-token'
      );
      expect(mockGetValidGitLabToken).toHaveBeenCalledWith(integration, { userId: 'actor-1' });
      await expect(
        getGitLabTokenForIntegration(null, { userId: 'actor-1' })
      ).resolves.toBeUndefined();
      expect(getGitLabInstanceUrlFromIntegration(integration)).toBe('https://gitlab.example.com');
    });
  });

  describe('getGitLabInstanceUrlForUser', () => {
    it('should return default URL when no integration exists', async () => {
      mockGetGitLabIntegration.mockResolvedValue(null);

      const { getGitLabInstanceUrlForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForUser('user-123');

      expect(result).toBe('https://gitlab.com');
      expect(mockGetGitLabIntegration).toHaveBeenCalledWith({ type: 'user', id: 'user-123' });
    });

    it('should return default URL when integration has no custom instance URL', async () => {
      mockGetGitLabIntegration.mockResolvedValue({
        id: 'integration-1',
        metadata: {},
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForUser('user-123');

      expect(result).toBe('https://gitlab.com');
    });

    it('should return custom instance URL from integration metadata', async () => {
      mockGetGitLabIntegration.mockResolvedValue({
        id: 'integration-1',
        metadata: {
          gitlab_instance_url: 'https://gitlab.mycompany.com',
        },
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForUser('user-123');

      expect(result).toBe('https://gitlab.mycompany.com');
    });

    it('should return default URL when metadata is null', async () => {
      mockGetGitLabIntegration.mockResolvedValue({
        id: 'integration-1',
        metadata: null,
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForUser('user-123');

      expect(result).toBe('https://gitlab.com');
    });
  });

  describe('getGitLabInstanceUrlForOrganization', () => {
    it('should return default URL when no integration exists', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(null);

      const { getGitLabInstanceUrlForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForOrganization('org-123');

      expect(result).toBe('https://gitlab.com');
      expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith('org-123', 'gitlab');
    });

    it('should return default URL when integration has no custom instance URL', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue({
        id: 'integration-1',
        metadata: {},
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForOrganization('org-123');

      expect(result).toBe('https://gitlab.com');
    });

    it('should return custom instance URL from integration metadata', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue({
        id: 'integration-1',
        metadata: {
          gitlab_instance_url: 'https://gitlab.enterprise.com',
        },
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForOrganization('org-123');

      expect(result).toBe('https://gitlab.enterprise.com');
    });

    it('should return default URL when metadata is null', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue({
        id: 'integration-1',
        metadata: null,
      } as PlatformIntegration);

      const { getGitLabInstanceUrlForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabInstanceUrlForOrganization('org-123');

      expect(result).toBe('https://gitlab.com');
    });
  });

  describe('getGitLabTokenForUser', () => {
    it('should return undefined when no integration exists', async () => {
      mockGetGitLabIntegration.mockResolvedValue(null);

      const { getGitLabTokenForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabTokenForUser('user-123');

      expect(result).toBeUndefined();
      expect(mockGetGitLabIntegration).toHaveBeenCalledWith({ type: 'user', id: 'user-123' });
    });

    it('should return token when integration exists', async () => {
      const mockIntegration = {
        id: 'integration-1',
        metadata: { access_token: 'test-token' },
      } as PlatformIntegration;
      mockGetGitLabIntegration.mockResolvedValue(mockIntegration);
      mockGetValidGitLabToken.mockResolvedValue('valid-token-123');

      const { getGitLabTokenForUser } = await import('./gitlab-integration-helpers');
      const result = await getGitLabTokenForUser('user-123');

      expect(result).toBe('valid-token-123');
      expect(mockGetValidGitLabToken).toHaveBeenCalledWith(mockIntegration, {
        userId: 'user-123',
      });
    });

    it('should throw TRPCError when token retrieval fails', async () => {
      const mockIntegration = {
        id: 'integration-1',
        metadata: { access_token: 'test-token' },
      } as PlatformIntegration;
      mockGetGitLabIntegration.mockResolvedValue(mockIntegration);
      mockGetValidGitLabToken.mockRejectedValue(new Error('Token refresh failed'));

      const { getGitLabTokenForUser } = await import('./gitlab-integration-helpers');

      await expect(getGitLabTokenForUser('user-123')).rejects.toThrow(
        'Failed to authenticate with GitLab integration'
      );
    });
  });

  describe('getGitLabTokenForOrganization', () => {
    it('should return undefined when no integration exists', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(null);

      const { getGitLabTokenForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabTokenForOrganization('org-123', 'actor-123');

      expect(result).toBeUndefined();
      expect(mockGetIntegrationForOrganization).toHaveBeenCalledWith('org-123', 'gitlab');
    });

    it('should return token when integration exists', async () => {
      const mockIntegration = {
        id: 'integration-1',
        metadata: { access_token: 'test-token' },
      } as PlatformIntegration;
      mockGetIntegrationForOrganization.mockResolvedValue(mockIntegration);
      mockGetValidGitLabToken.mockResolvedValue('org-valid-token-456');

      const { getGitLabTokenForOrganization } = await import('./gitlab-integration-helpers');
      const result = await getGitLabTokenForOrganization('org-123', 'actor-123');

      expect(result).toBe('org-valid-token-456');
      expect(mockGetValidGitLabToken).toHaveBeenCalledWith(mockIntegration, {
        userId: 'actor-123',
        organizationId: 'org-123',
      });
    });

    it('should throw TRPCError when token retrieval fails', async () => {
      const mockIntegration = {
        id: 'integration-1',
        metadata: { access_token: 'test-token' },
      } as PlatformIntegration;
      mockGetIntegrationForOrganization.mockResolvedValue(mockIntegration);
      mockGetValidGitLabToken.mockRejectedValue(new Error('Token refresh failed'));

      const { getGitLabTokenForOrganization } = await import('./gitlab-integration-helpers');

      await expect(getGitLabTokenForOrganization('org-123', 'actor-123')).rejects.toThrow(
        'Failed to authenticate with GitLab integration'
      );
    });
  });

  describe('validateGitLabRepoAccessForUser', () => {
    it('should return true when project is in repository list', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [
            { id: 1, name: 'project', full_name: 'group/project', private: false },
            { id: 2, name: 'other', full_name: 'group/other', private: true },
          ],
        })
      );

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/project');

      expect(result).toBe(true);
    });

    it('should return false when project is not in repository list', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildGitLabIntegration());

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/nonexistent');

      expect(result).toBe(false);
    });

    it('should perform case-insensitive matching', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [{ id: 1, name: 'Project', full_name: 'Group/Project', private: false }],
        })
      );

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/project');

      expect(result).toBe(true);
    });

    it('should return false when no integration exists', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(null);

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/project');

      expect(result).toBe(false);
    });

    it('should return false when project not found in non-empty repository list', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [{ id: 1, name: 'other', full_name: 'other/repo', private: false }],
        })
      );

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      // Search for a project that doesn't exist in the list
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/project');

      expect(result).toBe(false);
    });

    it('should return false when the connection requires reauthorization', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildGitLabIntegration({ auth_invalid_at: '2026-11-01T00:00:00.000Z' })
      );

      const { validateGitLabRepoAccessForUser } = await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForUser('user-123', 'group/project');

      expect(result).toBe(false);
    });
  });

  describe('validateGitLabRepoAccessForOrganization', () => {
    it('should return true when project is in repository list', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [
            { id: 1, name: 'project', full_name: 'org/project', private: false },
            { id: 2, name: 'other', full_name: 'org/other', private: true },
          ],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/project'
      );

      expect(result).toBe(true);
    });

    it('should return false when project is not in repository list', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [{ id: 1, name: 'project', full_name: 'org/project', private: false }],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/nonexistent'
      );

      expect(result).toBe(false);
    });

    it('should perform case-insensitive matching', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [{ id: 1, name: 'Project', full_name: 'ORG/PROJECT', private: false }],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/project'
      );

      expect(result).toBe(true);
    });

    it('should return false when no integration exists', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(null);

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/project'
      );

      expect(result).toBe(false);
    });

    it('should return false when project not found in non-empty repository list', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [{ id: 1, name: 'other', full_name: 'other/repo', private: false }],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/project'
      );

      expect(result).toBe(false);
    });

    it('should handle nested project paths', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          repositories: [
            { id: 1, name: 'project', full_name: 'org/subgroup/project', private: false },
          ],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/subgroup/project'
      );

      expect(result).toBe(true);
    });

    it('should return false when the connection requires reauthorization', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildGitLabIntegration({
          auth_invalid_at: '2026-11-01T00:00:00.000Z',
          repositories: [{ id: 1, name: 'project', full_name: 'org/project', private: false }],
        })
      );

      const { validateGitLabRepoAccessForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await validateGitLabRepoAccessForOrganization(
        'org-123',
        'actor-123',
        'org/project'
      );

      expect(result).toBe(false);
    });
  });

  describe('fetchGitLabRepositoriesForUser', () => {
    const buildIntegration = (overrides: Partial<PlatformIntegration> = {}): PlatformIntegration =>
      ({
        id: 'integration-1',
        platform: 'gitlab',
        integration_status: 'active',
        suspended_at: null,
        auth_invalid_at: null,
        metadata: {},
        repositories: [{ id: 1, name: 'project', full_name: 'group/project', private: false }],
        repositories_synced_at: '2024-01-01T00:00:00Z',
        ...overrides,
      }) as PlatformIntegration;

    it('should return cached repositories for an active integration', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration());

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([
        { id: 1, name: 'project', fullName: 'group/project', private: false },
      ]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
    });

    it('should return a synced empty list as the connected-empty snapshot', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration({ repositories: [] }));

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('should sync an integration whose repository list was never synced', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ repositories: [], repositories_synced_at: null })
      );
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      mockFetchGitLabProjects.mockResolvedValue([]);

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123');

      expect(mockFetchGitLabProjects).toHaveBeenCalledTimes(1);
      expect(result.repositories).toEqual([]);
    });

    it('should re-sync a synced empty list when forceRefresh is set', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(buildIntegration({ repositories: [] }));
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      mockFetchGitLabProjects.mockResolvedValue([
        { id: 2, name: 'new', full_name: 'group/new', private: false },
      ]);

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123', true);

      expect(mockFetchGitLabProjects).toHaveBeenCalledTimes(1);
      expect(result.repositories).toEqual([
        { id: 2, name: 'new', fullName: 'group/new', private: false },
      ]);
    });

    it('should return no repositories when the integration is suspended', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
        })
      );

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
    });

    it('should not refresh repositories for a suspended integration even with forceRefresh', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ integration_status: 'suspended' })
      );

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123', true);

      expect(result.integrationInstalled).toBe(false);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('should answer the unavailable result when the connection requires reauthorization', async () => {
      mockGetIntegrationForOwner.mockResolvedValue(
        buildIntegration({ auth_invalid_at: '2026-11-01T00:00:00.000Z' })
      );

      const { fetchGitLabRepositoriesForUser } = await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForUser('user-123');

      expect(result).toEqual({
        integrationInstalled: false,
        repositories: [],
        syncedAt: null,
        errorMessage: 'GitLab integration requires reauthorization',
      });
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });
  });

  describe('fetchGitLabRepositoriesForOrganization', () => {
    const buildIntegration = (overrides: Partial<PlatformIntegration> = {}): PlatformIntegration =>
      ({
        id: 'integration-1',
        platform: 'gitlab',
        integration_status: 'active',
        suspended_at: null,
        auth_invalid_at: null,
        metadata: {},
        repositories: [{ id: 1, name: 'project', full_name: 'org/project', private: false }],
        repositories_synced_at: '2024-01-01T00:00:00Z',
        ...overrides,
      }) as PlatformIntegration;

    it('should return cached repositories for an active integration', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([
        { id: 1, name: 'project', fullName: 'org/project', private: false },
      ]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
    });

    it('should return a synced empty list as the connected-empty snapshot', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration({ repositories: [] }));

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(result.integrationInstalled).toBe(true);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('should sync an integration whose repository list was never synced', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildIntegration({ repositories: [], repositories_synced_at: null })
      );
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      mockFetchGitLabProjects.mockResolvedValue([]);

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(mockFetchGitLabProjects).toHaveBeenCalledTimes(1);
      expect(result.repositories).toEqual([]);
    });

    it('should re-sync a synced empty list when forceRefresh is set', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration({ repositories: [] }));
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      mockFetchGitLabProjects.mockResolvedValue([
        { id: 2, name: 'new', full_name: 'org/new', private: false },
      ]);

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true);

      expect(mockFetchGitLabProjects).toHaveBeenCalledTimes(1);
      expect(result.repositories).toEqual([
        { id: 2, name: 'new', fullName: 'org/new', private: false },
      ]);
    });

    const loggedFailureLine = (): unknown => {
      const [message] = jest.mocked(mockLogExceptInTest).mock.calls[0] ?? [];
      if (message === undefined) throw new Error('no failure line was logged');
      return JSON.parse(message);
    };

    it('reports a GitLab rate limit as a retryable gitlab_status failure', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const { GitLabProjectsFetchError } =
        await import('@/lib/integrations/platforms/gitlab/adapter');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabProjectsFetchError(429, 'GitLab projects fetch failed: 429')
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        name: 'GitLabRepositoriesFetchError',
        failure: { kind: 'gitlab_status', gitlabStatus: 429 },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'gitlab_status',
        gitlabStatus: 429,
        retryable: true,
      });
    });

    it('reports a credential-broker refusal with its broker status', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      const { GitLabCredentialResolutionError } =
        await import('@/lib/integrations/platforms/gitlab/credential-errors');
      mockGetValidGitLabToken.mockRejectedValue(
        new GitLabCredentialResolutionError('reconnect_required', {
          code: 'UNAUTHORIZED',
          message: 'GitLab integration must be reconnected',
        })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: { kind: 'credential_broker', brokerStatus: 'reconnect_required' },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'credential_broker',
        brokerStatus: 'reconnect_required',
        retryable: false,
      });
    });

    it('gives an invalid project listing a stable reason', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const { GitLabProjectsResponseError } =
        await import('@/lib/integrations/platforms/gitlab/adapter');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabProjectsResponseError('GitLab projects fetch returned an invalid response')
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: {
          kind: 'other',
          errorName: 'GitLabProjectsResponseError',
          reason: 'invalid_response',
        },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabProjectsResponseError',
        reason: 'invalid_response',
        retryable: false,
      });
    });

    it('reports an unexpected failure as other and still rethrows it', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      mockFetchGitLabProjects.mockRejectedValue(new Error('socket hang up'));

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        name: 'GitLabRepositoriesFetchError',
        failure: { kind: 'other', errorName: 'Error' },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'Error',
        retryable: false,
      });
    });

    it('reports transient instance-host resolution as retryable', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const { GitLabInstanceUrlError } =
        await import('@/lib/integrations/platforms/gitlab/instance-url');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabInstanceUrlError('GitLab instance URL host could not be resolved.', {
          transient: true,
        })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: {
          kind: 'other',
          errorName: 'GitLabInstanceUrlError',
          reason: 'transient_network',
        },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabInstanceUrlError',
        reason: 'transient_network',
        retryable: true,
      });
    });

    it('reports a permanent instance-URL error as not retryable', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const { GitLabInstanceUrlError } =
        await import('@/lib/integrations/platforms/gitlab/instance-url');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabInstanceUrlError('GitLab instance URL host is not allowed.')
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: { kind: 'other', errorName: 'GitLabInstanceUrlError' },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabInstanceUrlError',
        retryable: false,
      });
    });

    it('reports a listing-budget timeout as retryable', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const { GitLabListingTimeoutError } =
        await import('@/lib/integrations/platforms/gitlab/adapter');
      mockFetchGitLabProjects.mockRejectedValue(
        new GitLabListingTimeoutError(
          'GitLab pagination limit exceeded: project listing did not finish within 60 s'
        )
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: { kind: 'other', errorName: 'GitLabListingTimeoutError', reason: 'timeout' },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabListingTimeoutError',
        reason: 'timeout',
        retryable: true,
      });
    });

    it('reports an abort timeout as retryable', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
      mockGetValidGitLabToken.mockResolvedValue('valid-token');
      const timeout = new Error('The operation was aborted due to timeout');
      timeout.name = 'TimeoutError';
      mockFetchGitLabProjects.mockRejectedValue(timeout);

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');

      await expect(
        fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true)
      ).rejects.toMatchObject({
        failure: { kind: 'other', errorName: 'TimeoutError', reason: 'timeout' },
      });

      expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
      expect(loggedFailureLine()).toEqual({
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'TimeoutError',
        reason: 'timeout',
        retryable: true,
      });
    });

    it('should return no repositories when the integration is suspended', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildIntegration({
          integration_status: 'suspended',
          suspended_at: '2026-06-25 18:00:00+00',
        })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
    });

    it('should not refresh repositories for a suspended integration even with forceRefresh', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildIntegration({ integration_status: 'suspended' })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123', true);

      expect(result.integrationInstalled).toBe(false);
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('should answer the unavailable result when the connection requires reauthorization', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildIntegration({ auth_invalid_at: '2026-11-01T00:00:00.000Z' })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(result).toEqual({
        integrationInstalled: false,
        repositories: [],
        syncedAt: null,
        errorMessage: 'GitLab integration requires reauthorization',
      });
      expect(mockFetchGitLabProjects).not.toHaveBeenCalled();
      expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    });

    it('should report a connection that was never marked active as not configured', async () => {
      mockGetIntegrationForOrganization.mockResolvedValue(
        buildIntegration({ integration_status: null })
      );

      const { fetchGitLabRepositoriesForOrganization } =
        await import('./gitlab-integration-helpers');
      const result = await fetchGitLabRepositoriesForOrganization('org-123', 'actor-123');

      expect(result.integrationInstalled).toBe(false);
      expect(result.repositories).toEqual([]);
      expect(result.errorMessage).toBe('GitLab integration is not properly configured');
    });
  });
});
