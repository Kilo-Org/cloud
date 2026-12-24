import { describe, expect, it, vi } from 'vitest';
import type * as FoldForSearchModule from '@/i18n/fold-for-search';

import {
  bindingsForProfile,
  filterRepositoryOptions,
  findRepoBinding,
  mergeRepositoryOptions,
  repoPlatformBadge,
  repositoryOptionKey,
} from '@/components/profiles/repo-bindings-model';

const foldSpy = vi.hoisted(() => vi.fn());

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<typeof FoldForSearchModule>();
  return {
    foldForSearch: (value: string) => {
      foldSpy(value);
      return actual.foldForSearch(value);
    },
  };
});

const GITHUB = [
  { fullName: 'acme/api', private: true },
  { fullName: 'acme/web', private: false },
];
const GITLAB = [{ fullName: 'acme/infra', private: false }];

describe('mergeRepositoryOptions', () => {
  it('lists GitHub rows first, then GitLab, tagged with their platform', () => {
    expect(mergeRepositoryOptions(GITHUB, GITLAB)).toEqual([
      { platform: 'github', fullName: 'acme/api', private: true, foldedFullName: 'acme/api' },
      { platform: 'github', fullName: 'acme/web', private: false, foldedFullName: 'acme/web' },
      { platform: 'gitlab', fullName: 'acme/infra', private: false, foldedFullName: 'acme/infra' },
    ]);
  });

  it('returns an empty list when neither provider has rows', () => {
    expect(mergeRepositoryOptions([], [])).toEqual([]);
  });

  it('keeps the same full name on both platforms as two distinct options', () => {
    const merged = mergeRepositoryOptions(
      [{ fullName: 'acme/api', private: false }],
      [{ fullName: 'acme/api', private: true }]
    );
    expect(merged.map(repo => repositoryOptionKey(repo))).toEqual([
      'github:acme/api',
      'gitlab:acme/api',
    ]);
  });
});

describe('filterRepositoryOptions', () => {
  const options = mergeRepositoryOptions(GITHUB, GITLAB);

  it('returns every option for a blank or whitespace query', () => {
    expect(filterRepositoryOptions(options, '')).toHaveLength(3);
    expect(filterRepositoryOptions(options, '   ')).toHaveLength(3);
  });

  it('matches a full name case-insensitively', () => {
    expect(filterRepositoryOptions(options, 'API').map(repo => repo.fullName)).toEqual([
      'acme/api',
    ]);
    expect(filterRepositoryOptions(options, 'acme/').map(repo => repo.fullName)).toEqual([
      'acme/api',
      'acme/web',
      'acme/infra',
    ]);
  });

  it('matches an accented query against an unaccented full name', () => {
    const repos = mergeRepositoryOptions([{ fullName: 'acme/repo-1', private: false }], []);
    expect(filterRepositoryOptions(repos, 'rëpo').map(repo => repo.fullName)).toEqual([
      'acme/repo-1',
    ]);
    expect(filterRepositoryOptions(repos, 'repo').map(repo => repo.fullName)).toEqual([
      'acme/repo-1',
    ]);
  });

  it('returns no rows when nothing matches', () => {
    expect(filterRepositoryOptions(options, 'zzz')).toEqual([]);
  });

  it('falls back to folding fullName when an option has no precomputed folded name', () => {
    const plain = [{ platform: 'github' as const, fullName: 'Acme/Café', private: false }];
    expect(filterRepositoryOptions(plain, 'CAFE').map(repo => repo.fullName)).toEqual([
      'Acme/Café',
    ]);
  });

  it('folds prebuilt option names once at merge time, not per search', () => {
    const repos = mergeRepositoryOptions(
      Array.from({ length: 50 }, (_, index) => ({
        fullName: `acme/repo-${index}`,
        private: false,
      })),
      []
    );
    foldSpy.mockClear();

    expect(filterRepositoryOptions(repos, 'REPO-4').map(repo => repo.fullName)).toHaveLength(11);
    // Only the trimmed query is folded; every row reuses its precomputed name.
    expect(foldSpy).toHaveBeenCalledTimes(1);
    expect(foldSpy).toHaveBeenCalledWith('REPO-4');

    foldSpy.mockClear();
    expect(filterRepositoryOptions(repos, '   ')).toHaveLength(50);
    expect(foldSpy).not.toHaveBeenCalled();
  });
});

describe('findRepoBinding', () => {
  const bindings = [
    { repoFullName: 'Acme/API', platform: 'github', profileId: 'p1', profileName: 'One' },
    { repoFullName: 'acme/api', platform: 'gitlab', profileId: 'p2', profileName: 'Two' },
  ];

  it('matches platform and full name case-insensitively', () => {
    expect(findRepoBinding(bindings, 'acme/api', 'github')?.profileId).toBe('p1');
    expect(findRepoBinding(bindings, 'ACME/API', 'gitlab')?.profileId).toBe('p2');
  });

  it('does not match across platforms', () => {
    expect(findRepoBinding(bindings, 'acme/api', 'gitlab')?.profileId).toBe('p2');
    expect(findRepoBinding(bindings, 'acme/web', 'github')).toBeUndefined();
  });
});

describe('bindingsForProfile', () => {
  it('keeps only the bindings owned by the profile', () => {
    const bindings = [
      { repoFullName: 'a/one', platform: 'github', profileId: 'p1', profileName: 'One' },
      { repoFullName: 'a/two', platform: 'github', profileId: 'p2', profileName: 'Two' },
      { repoFullName: 'a/three', platform: 'gitlab', profileId: 'p1', profileName: 'One' },
    ];
    expect(bindingsForProfile(bindings, 'p1').map(binding => binding.repoFullName)).toEqual([
      'a/one',
      'a/three',
    ]);
  });
});

describe('repoPlatformBadge', () => {
  it('renders GL for GitLab and GH for GitHub and anything unknown', () => {
    expect(repoPlatformBadge('gitlab')).toBe('GL');
    expect(repoPlatformBadge('github')).toBe('GH');
    expect(repoPlatformBadge('bitbucket')).toBe('GH');
  });
});
