import { automatedReviewBranchExclusion } from './branch-exclusions';

describe('automatedReviewBranchExclusion', () => {
  const config = {
    excluded_base_branches: ['release', 'production'],
    repository_excluded_base_branches: [
      { repository_id: 101, repo_full_name: 'acme/api', branches: ['main'] },
      { repository_id: 'uuid-202', repo_full_name: 'ws/web', branches: ['develop'] },
    ],
  };

  it('matches the owner-wide list for any repository', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 999, baseBranch: 'release' })
    ).toBe('global');
  });

  it('matches a repository entry by exact typed ID', () => {
    expect(automatedReviewBranchExclusion(config, { repositoryId: 101, baseBranch: 'main' })).toBe(
      'repository'
    );
  });

  it('reports the repository scope when both lists match', () => {
    const bothMatch = {
      excluded_base_branches: ['main'],
      repository_excluded_base_branches: [
        { repository_id: 101, repo_full_name: 'acme/api', branches: ['main'] },
      ],
    };
    expect(
      automatedReviewBranchExclusion(bothMatch, { repositoryId: 101, baseBranch: 'main' })
    ).toBe('repository');
  });

  it('does not match another repository entry', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 303, baseBranch: 'main' })
    ).toBeNull();
  });

  it('returns null for an unlisted target branch', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 101, baseBranch: 'feature/x' })
    ).toBeNull();
    expect(
      automatedReviewBranchExclusion({}, { repositoryId: 101, baseBranch: 'main' })
    ).toBeNull();
  });

  it('matches branch names case-sensitively', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 101, baseBranch: 'Main' })
    ).toBeNull();
  });

  it('matches repository IDs by exact type and never by display name', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: '101', baseBranch: 'main' })
    ).toBeNull();
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 'uuid-202', baseBranch: 'develop' })
    ).toBe('repository');
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 999, baseBranch: 'acme/api' })
    ).toBeNull();
  });
});
