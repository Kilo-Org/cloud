import { describe, expect, it } from '@jest/globals';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  buildRepositoryPickerGroups,
  buildRepositoryPickerLayout,
  computeRepositoryPickerWindow,
  createRepositoryLookup,
  createRepositorySearchIndex,
  filterRepositoryPickerGroups,
  findUniqueRepository,
  partitionRepositories,
  repositoryOptionKey,
  resolveRepositoryPickerScrollWindow,
} from './repository-partitions';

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

describe('repository URL lookup', () => {
  it('matches case-insensitively, filters by platform, and treats duplicate integrations as ambiguous', () => {
    const githubA = repo({ id: '1', fullName: 'Acme/Repo', platform: 'github' });
    const githubB = repo({
      id: '1',
      fullName: 'acme/repo',
      platform: 'github',
      platformIntegrationId: 'integration-2',
    });
    const gitlab = repo({ id: '2', fullName: 'acme/repo', platform: 'gitlab' });

    const ambiguous = createRepositoryLookup([githubA, githubB, gitlab]);
    expect(findUniqueRepository(ambiguous, 'ACME/REPO', null)).toBeUndefined();
    expect(findUniqueRepository(ambiguous, 'acme/repo', 'github')).toBeUndefined();
    expect(findUniqueRepository(ambiguous, 'acme/repo', 'gitlab')).toBe(gitlab);

    const uniquePlatform = createRepositoryLookup([githubA, gitlab]);
    expect(findUniqueRepository(uniquePlatform, 'acme/repo', 'github')).toBe(githubA);
    expect(findUniqueRepository(uniquePlatform, 'missing/repo', null)).toBeUndefined();
  });

  it('reads each catalog name once when building the lookup, not on repeated lookups', () => {
    let reads = 0;
    const tracked = (id: string, fullName: string): RepositoryOption => ({
      id,
      private: false,
      platform: 'github',
      platformIntegrationId: 'integration-1',
      get fullName() {
        reads += 1;
        return fullName;
      },
    });
    const repositories = Array.from({ length: 500 }, (_, index) =>
      tracked(`${index}`, `acme/repository-${index}`)
    );

    const lookup = createRepositoryLookup(repositories);
    expect(reads).toBe(repositories.length);
    const readsAfterBuild = reads;

    for (let iteration = 0; iteration < 200; iteration += 1) {
      expect(findUniqueRepository(lookup, `acme/repository-${iteration}`, 'github')?.id).toBe(
        `${iteration}`
      );
    }
    expect(reads).toBe(readsAfterBuild);
  });
});

describe('repository picker partitions, search, and window', () => {
  it('keeps recent and grouped order while searching the whole catalog including offscreen rows', () => {
    const repositories = Array.from({ length: 2000 }, (_, index) => ({
      id: index + 1,
      fullName: `acme/repository-${String(index).padStart(5, '0')}`,
      private: false,
      platform: (index % 2 === 0 ? 'github' : 'gitlab') as 'github' | 'gitlab',
      platformIntegrationId: 'integration-1',
      platformAccountLogin: 'alice',
    }));
    const groups = buildRepositoryPickerGroups(partitionRepositories(repositories, []), [], true);
    expect(groups.map(group => group.heading)).toEqual(['alice', 'GitLab']);

    const index = createRepositorySearchIndex(repositories);
    const filtered = filterRepositoryPickerGroups(groups, index, 'REPOSITORY-01999');
    expect(
      filtered.flatMap(group => group.repositories).map(repository => repository.fullName)
    ).toEqual(['acme/repository-01999']);

    const layout = buildRepositoryPickerLayout(groups);
    expect(layout.entries.length).toBe(2002);
    const window = computeRepositoryPickerWindow(layout, 0);
    const mounted = layout.entries.slice(window.start, window.end);
    expect(mounted.length).toBeLessThan(40);
    expect(mounted.length).toBeLessThan(repositories.length / 10);

    const scrolled = resolveRepositoryPickerScrollWindow(layout, 5000, 256, window);
    expect(scrolled.changed).toBe(true);
    expect(scrolled.range.start).toBeGreaterThan(window.start);
  });

  it('matches separator-stripped subsequence queries ignoring case', () => {
    const repositories = [
      repo({ id: '1', fullName: 'Kilo-Org/Cloud' }),
      repo({ id: '2', fullName: 'acme/other' }),
    ];
    const groups = buildRepositoryPickerGroups(partitionRepositories(repositories, []), [], false);
    const index = createRepositorySearchIndex(repositories);

    const filtered = filterRepositoryPickerGroups(groups, index, 'kiloorgcloud');
    expect(
      filtered.flatMap(group => group.repositories).map(repository => repository.fullName)
    ).toEqual(['Kilo-Org/Cloud']);
  });

  it('reads repository keys only for the mounted window of a large layout', () => {
    let idReads = 0;
    const repositories = Array.from({ length: 2000 }, (_, index) => ({
      fullName: `acme/repository-${index}`,
      private: false,
      platform: 'github' as const,
      platformIntegrationId: 'integration-1',
      get id() {
        idReads += 1;
        return index;
      },
    }));
    const groups = buildRepositoryPickerGroups(
      {
        githubRepoGroups: { GitHub: repositories },
        hasMultipleGitHubAccounts: false,
        gitlabRepos: [],
        bitbucketRepos: [],
        otherRepos: [],
        filteredUnifiedRepos: repositories,
      },
      [],
      false
    );
    const layout = buildRepositoryPickerLayout(groups);
    expect(idReads).toBe(0);

    expect(layout.entries[0]).toMatchObject({
      type: 'option',
      key: 'option:all:github:integration-1:0',
      top: 0,
    });
    expect(idReads).toBe(1);

    const window = computeRepositoryPickerWindow(layout, 0);
    layout.entries.slice(window.start, window.end);
    expect(idReads).toBeGreaterThan(0);
    expect(idReads).toBeLessThan(100);
    expect(idReads).toBeLessThan(repositories.length / 10);
  });
});
