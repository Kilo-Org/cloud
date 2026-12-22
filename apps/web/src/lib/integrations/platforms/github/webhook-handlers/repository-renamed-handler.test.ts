import { beforeEach, describe, expect, it } from '@jest/globals';
import type { GitHubAppType } from '../app-selector';

const mockFetchGitHubRepositoryById = jest.fn<
  Promise<{ id: number; name: string; full_name: string; private: boolean } | null>,
  [string, number, GitHubAppType]
>();
const mockRenameGitHubInstallationRepository = jest.fn<
  Promise<boolean>,
  [
    {
      installationId: string;
      appType: GitHubAppType;
      repository: { id: number; name: string; full_name: string; private?: boolean };
    },
  ]
>();

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchGitHubRepositoryById: (
    installationId: string,
    repositoryId: number,
    appType: GitHubAppType
  ) => mockFetchGitHubRepositoryById(installationId, repositoryId, appType),
}));

jest.mock('@/lib/integrations/db/github-installations', () => ({
  renameGitHubInstallationRepository: (input: {
    installationId: string;
    appType: GitHubAppType;
    repository: { id: number; name: string; full_name: string; private?: boolean };
  }) => mockRenameGitHubInstallationRepository(input),
}));

import { handleRepositoryRenamed } from './repository-renamed-handler';

describe('handleRepositoryRenamed', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('persists authoritative live repository metadata fetched by immutable id rather than stale payload fields', async () => {
    mockFetchGitHubRepositoryById.mockResolvedValueOnce({
      id: 1250230415,
      name: 'hq-current',
      full_name: 'acme/hq-current',
      private: false,
    });
    mockRenameGitHubInstallationRepository.mockResolvedValueOnce(true);

    const response = await handleRepositoryRenamed(
      {
        action: 'renamed',
        installation: { id: 195967845 },
        repository: {
          id: 1250230415,
          name: 'hq-older',
          full_name: 'acme/hq-older',
          private: true,
        },
      },
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockFetchGitHubRepositoryById).toHaveBeenCalledWith('195967845', 1250230415, 'standard');
    expect(mockRenameGitHubInstallationRepository).toHaveBeenCalledWith({
      installationId: '195967845',
      appType: 'standard',
      repository: {
        id: 1250230415,
        name: 'hq-current',
        full_name: 'acme/hq-current',
        private: false,
      },
    });
  });

  it('skips cache updates when the repository is no longer accessible on GitHub', async () => {
    mockFetchGitHubRepositoryById.mockResolvedValueOnce(null);

    const response = await handleRepositoryRenamed(
      {
        action: 'renamed',
        installation: { id: 195967845 },
        repository: {
          id: 1250230415,
          name: 'hq',
          full_name: 'acme/hq',
          private: true,
        },
      },
      'standard'
    );

    expect(response.status).toBe(200);
    expect(mockRenameGitHubInstallationRepository).not.toHaveBeenCalled();
  });
});
