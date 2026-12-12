import { automatedReviewBranchExclusion } from './branch-exclusions';

describe('automatedReviewBranchExclusion', () => {
  const config = {
    excluded_base_branches: ['release', 'production'],
    repository_excluded_base_branches: [
      { repository_id: 101, repo_full_name: 'acme/api', branches: ['main'] },
      { repository_id: 'uuid-202', repo_full_name: 'ws/web', branches: ['develop'] },
    ],
  };

  it('matches an excluded source branch even when the target branch is allowed', () => {
    const target = { repositoryId: 999, headBranch: 'release' };

    expect(automatedReviewBranchExclusion(config, target)).toBe('global');
  });

  it('matches an excluded source branch by exact typed repository ID', () => {
    expect(automatedReviewBranchExclusion(config, { repositoryId: 101, headBranch: 'main' })).toBe(
      'repository'
    );
  });

  it('reports the repository scope when both lists match', () => {
    const bothMatch = { ...config, excluded_base_branches: ['main'] };
    expect(
      automatedReviewBranchExclusion(bothMatch, { repositoryId: 101, headBranch: 'main' })
    ).toBe('repository');
  });

  it('does not match another repository entry', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 303, headBranch: 'main' })
    ).toBeNull();
  });

  it('returns null for an unlisted source branch', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 101, headBranch: 'feature/x' })
    ).toBeNull();
    expect(
      automatedReviewBranchExclusion({}, { repositoryId: 101, headBranch: 'main' })
    ).toBeNull();
  });

  it('matches branch names case-sensitively', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 101, headBranch: 'Main' })
    ).toBeNull();
  });

  it('matches repository IDs by exact type and never by display name', () => {
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: '101', headBranch: 'main' })
    ).toBeNull();
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 'uuid-202', headBranch: 'develop' })
    ).toBe('repository');
    expect(
      automatedReviewBranchExclusion(config, { repositoryId: 999, headBranch: 'acme/api' })
    ).toBeNull();
  });
});
