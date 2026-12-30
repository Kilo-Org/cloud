import { describe, expect, it } from '@jest/globals';
import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  buildRepositoryLookup,
  buildRepositoryPickerGroups,
  buildRepositoryPickerLayout,
  filterRepositoryPickerGroups,
  findPromptRepositoryMatch,
  findRepositoryForUrl,
  partitionRepositories,
  repositoryOptionKey,
  resolvePromptRepositoryMatch,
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

describe('repository lookup and prompt matching', () => {
  it('matches case-insensitively and filters by provider', () => {
    const github = repo({ id: '1', fullName: 'Acme/Widgets', platform: 'github' });
    const gitlab = repo({
      id: '2',
      fullName: 'Acme/Widgets',
      platform: 'gitlab',
      platformIntegrationId: 'integration-2',
    });
    const lookup = buildRepositoryLookup([github, gitlab]);

    expect(findRepositoryForUrl(lookup, 'https://github.com/acme/widgets')).toBe(github);
    expect(findRepositoryForUrl(lookup, 'https://gitlab.com/ACME/widgets')).toBe(gitlab);
    expect(findRepositoryForUrl(lookup, 'https://github.com/acme/missing')).toBeUndefined();
  });

  it('treats duplicate provider/account matches as ambiguous and falls through to a later unique URL', () => {
    const first = repo({
      id: '1',
      fullName: 'acme/dup',
      platformAccountLogin: 'alice',
      platformIntegrationId: 'integration-1',
    });
    const second = repo({
      id: '2',
      fullName: 'acme/dup',
      platformAccountLogin: 'bob',
      platformIntegrationId: 'integration-2',
    });
    const unique = repo({ id: '3', fullName: 'acme/unique', platformAccountLogin: 'alice' });
    const lookup = buildRepositoryLookup([first, second, unique]);

    expect(findRepositoryForUrl(lookup, 'https://github.com/acme/dup')).toBeUndefined();
    expect(
      findPromptRepositoryMatch(
        lookup,
        'https://github.com/acme/dup https://github.com/acme/unique'
      )?.repository
    ).toBe(unique);
  });

  it('reuses a matching URL prefix until the prefix, boundary, or lookup changes', () => {
    const target = repo({ id: '1', fullName: 'acme/target' });
    const lookup = buildRepositoryLookup([target]);
    const url = 'https://github.com/acme/target';
    const initial = resolvePromptRepositoryMatch(lookup, `check ${url} `, undefined);
    expect(initial?.repository).toBe(target);

    expect(resolvePromptRepositoryMatch(lookup, `check ${url} now`, initial)).toBe(initial);
    expect(resolvePromptRepositoryMatch(lookup, `prefix check ${url} more`, initial)).not.toBe(
      initial
    );
    expect(resolvePromptRepositoryMatch(lookup, `check ${url}now`, initial)).not.toBe(initial);

    const rebuilt = buildRepositoryLookup([target]);
    expect(resolvePromptRepositoryMatch(rebuilt, `check ${url} now`, initial)).not.toBe(initial);
  });

  it('anchors the cached prompt match at the actual regex offset, not an earlier URL prefix', () => {
    const app = repo({ id: '1', fullName: 'acme/app' });
    const appX = repo({ id: '2', fullName: 'acme/appx' });
    const lookup = buildRepositoryLookup([app, appX]);
    const initial = resolvePromptRepositoryMatch(
      lookup,
      'https://github.com/acme/app-old https://github.com/acme/app ',
      undefined
    );
    expect(initial?.repository).toBe(app);

    const next = resolvePromptRepositoryMatch(
      lookup,
      'https://github.com/acme/app-old https://github.com/acme/appx ',
      initial
    );
    expect(next?.repository).toBe(appX);
  });

  it('invalidates the cache when trailing punctuation becomes part of the URL', () => {
    const base = repo({ id: '1', fullName: 'acme/repo' });
    const qualified = repo({ id: '2', fullName: 'acme/repo.foo' });
    const lookup = buildRepositoryLookup([base, qualified]);
    const initial = resolvePromptRepositoryMatch(
      lookup,
      'https://github.com/acme/repo.',
      undefined
    );
    expect(initial?.repository).toBe(base);

    const next = resolvePromptRepositoryMatch(lookup, 'https://github.com/acme/repo.foo', initial);
    expect(next?.repository).toBe(qualified);
  });
});

describe('repository picker groups and windowing layout', () => {
  it('preserves recent and group ordering and filters before laying out the full result', () => {
    const recent = repo({ id: 'recent', fullName: 'acme/recent', platformAccountLogin: 'alice' });
    const first = repo({ id: '1', fullName: 'acme/alpha', platformAccountLogin: 'alice' });
    const second = repo({ id: '2', fullName: 'acme/beta', platformAccountLogin: 'bob' });
    const recentRepos = [recent];
    const partitions = partitionRepositories([recent, first, second], recentRepos);
    const groups = buildRepositoryPickerGroups(partitions, recentRepos, true);

    expect(groups.map(group => group.heading)).toEqual(['Recently used', 'alice', 'bob']);

    const filtered = filterRepositoryPickerGroups(groups, 'beta');
    expect(filtered.map(group => group.heading)).toEqual(['bob']);
    expect(filtered[0]?.repositories).toEqual([second]);

    const layout = buildRepositoryPickerLayout(groups, '');
    expect(layout.options.map(option => option.repo.fullName)).toEqual([
      'acme/recent',
      'acme/alpha',
      'acme/beta',
    ]);
    expect(layout.entries.filter(entry => entry.type === 'heading')).toHaveLength(3);
    expect(layout.totalHeight).toBeGreaterThan(0);
  });
});
