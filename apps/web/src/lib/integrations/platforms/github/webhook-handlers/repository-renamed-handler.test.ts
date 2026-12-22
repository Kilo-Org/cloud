import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { GitHubAppType } from '../app-selector';

const mockRenameGitHubInstallationRepository =
  jest.fn<
    (input: {
      installationId: string;
      appType: GitHubAppType;
      repository: { id: number; name: string; full_name: string; private?: boolean };
    }) => Promise<boolean>
  >();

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

  it('updates cached installation repositories by immutable repository id', async () => {
    mockRenameGitHubInstallationRepository.mockResolvedValueOnce(true);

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
    expect(mockRenameGitHubInstallationRepository).toHaveBeenCalledWith({
      installationId: '195967845',
      appType: 'standard',
      repository: {
        id: 1250230415,
        name: 'hq',
        full_name: 'acme/hq',
        private: true,
      },
    });
  });
});
