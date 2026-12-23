import { describe, expect, it } from '@jest/globals';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import { partitionRepositories, repositoryOptionKey } from './repository-partitions';

function repo(overrides: Partial<RepositoryOption> & { id: string }): RepositoryOption {
  return {
    fullName: `acme/${overrides.id}`,
    private: false,
    platform: 'github',
    platformIntegrationId: 'integration-1',
    ...overrides,
  };
}

describe('repositoryOptionKey', () => {
  it('includes platform, integration, and repository id', () => {
    expect(
      repositoryOptionKey(
        repo({ id: '1', platform: 'gitlab', platformIntegrationId: 'integration-2' })
      )
    ).toBe('gitlab:integration-2:1');
    expect(
      repositoryOptionKey(repo({ id: '2', platform: undefined, platformIntegrationId: undefined }))
    ).toBe('other::2');
    expect(repositoryOptionKey(repo({ id: '3', platformAccountLogin: 'alice' }))).toBe(
      'github:integration-1:3'
    );
  });
});

describe('partitionRepositories', () => {
  it('returns empty partitions for empty input', () => {
    expect(partitionRepositories([], [])).toEqual({
      githubRepoGroups: {},
      hasMultipleGitHubAccounts: false,
      gitlabRepos: [],
      bitbucketRepos: [],
      otherRepos: [],
      filteredUnifiedRepos: [],
    });
  });

  it('excludes recent repositories by platform, integration, and id', () => {
    const recentGithub = repo({
      id: '1',
      fullName: 'acme/recent',
      platformAccountLogin: 'alice',
    });
    const sameIdDifferentPlatform = repo({ id: '1', platform: 'gitlab', fullName: 'acme/gitlab' });
    const sameIdDifferentIntegration = repo({
      id: '1',
      platformIntegrationId: 'integration-2',
      platformAccountLogin: 'bob',
    });

    const result = partitionRepositories(
      [recentGithub, sameIdDifferentPlatform, sameIdDifferentIntegration],
      [recentGithub]
    );

    expect(result.filteredUnifiedRepos).toEqual([
      sameIdDifferentPlatform,
      sameIdDifferentIntegration,
    ]);
    expect(result.gitlabRepos).toEqual([sameIdDifferentPlatform]);
    expect(result.githubRepoGroups).toEqual({
      bob: [sameIdDifferentIntegration],
    });
    expect(result.hasMultipleGitHubAccounts).toBe(false);
  });

  it('groups GitHub repositories by account login and preserves encounter order', () => {
    const firstAlice = repo({ id: '1', platformAccountLogin: 'alice' });
    const gitlab = repo({ id: '2', platform: 'gitlab' });
    const ungrouped = repo({ id: '3' });
    const secondAlice = repo({ id: '4', platformAccountLogin: 'alice' });
    const bob = repo({ id: '5', platformAccountLogin: 'bob' });

    const result = partitionRepositories([firstAlice, gitlab, ungrouped, secondAlice, bob], []);

    expect(Object.keys(result.githubRepoGroups)).toEqual(['alice', 'GitHub', 'bob']);
    expect(result.githubRepoGroups.alice).toEqual([firstAlice, secondAlice]);
    expect(result.githubRepoGroups.GitHub).toEqual([ungrouped]);
    expect(result.githubRepoGroups.bob).toEqual([bob]);
    expect(result.hasMultipleGitHubAccounts).toBe(true);
    expect(result.gitlabRepos).toEqual([gitlab]);
    expect(result.filteredUnifiedRepos).toEqual([firstAlice, gitlab, ungrouped, secondAlice, bob]);
  });

  it('handles prototype-named account logins safely', () => {
    const constructorRepo = repo({ id: '1', platformAccountLogin: 'constructor' });
    const toStringRepo = repo({ id: '2', platformAccountLogin: 'toString' });

    const result = partitionRepositories([constructorRepo, toStringRepo], []);

    expect(Object.keys(result.githubRepoGroups)).toEqual(['constructor', 'toString']);
    expect(result.githubRepoGroups.constructor).toEqual([constructorRepo]);
    expect(result.githubRepoGroups.toString).toEqual([toStringRepo]);
    expect(result.hasMultipleGitHubAccounts).toBe(true);
  });

  it('separates platforms and platform-less repositories while preserving order', () => {
    const github = repo({ id: '1' });
    const gitlab = repo({ id: '2', platform: 'gitlab' });
    const bitbucket = repo({ id: '3', platform: 'bitbucket' });
    const other = repo({ id: '4', platform: undefined });
    const lateGithub = repo({ id: '5', platformAccountLogin: 'alice' });

    const result = partitionRepositories([github, gitlab, bitbucket, other, lateGithub], []);

    expect(result.githubRepoGroups.GitHub).toEqual([github]);
    expect(result.githubRepoGroups.alice).toEqual([lateGithub]);
    expect(result.hasMultipleGitHubAccounts).toBe(true);
    expect(result.gitlabRepos).toEqual([gitlab]);
    expect(result.bitbucketRepos).toEqual([bitbucket]);
    expect(result.otherRepos).toEqual([other]);
    expect(result.filteredUnifiedRepos).toEqual([github, gitlab, bitbucket, other, lateGithub]);
  });
});
