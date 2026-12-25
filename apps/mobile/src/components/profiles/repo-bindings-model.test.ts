import { describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';

import {
  bindingsForProfile,
  filterRepositoryOptions,
  findRepoBinding,
  mergeRepositoryOptions,
  repoPlatformBadge,
  repositoryOptionKey,
} from '@/components/profiles/repo-bindings-model';

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<{ foldForSearch: typeof foldForSearch }>();
  return {
    ...actual,
    foldForSearch: vi.fn(actual.foldForSearch),
  };
});

const foldForSearchSpy = vi.mocked(foldForSearch);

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

  it('precomputes the folded name once for each option', () => {
    foldForSearchSpy.mockClear();
    const merged = mergeRepositoryOptions(
      [{ fullName: 'Acme/Rëpo-1', private: false }],
      [{ fullName: 'Acme/Ñandú', private: true }]
    );
    expect(merged.map(repo => repo.foldedFullName)).toEqual(['acme/repo-1', 'acme/nandu']);
    expect(foldForSearchSpy).toHaveBeenCalledTimes(2);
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

  it('returns every option in order for a blank, whitespace, or diacritic-only query', () => {
    for (const query of ['', '   ', '\u0301']) {
      expect(
        filterRepositoryOptions(options, query).map(repo => repositoryOptionKey(repo))
      ).toEqual(options.map(repo => repositoryOptionKey(repo)));
    }
  });

  it('folds repository names once at build time and only folds the query per search', () => {
    const repos = mergeRepositoryOptions(
      [
        { fullName: 'Acme/API', private: false },
        { fullName: 'acme/web', private: true },
        { fullName: 'acme/repo-1', private: false },
      ],
      []
    );
    foldForSearchSpy.mockClear();

    expect(filterRepositoryOptions(repos, 'RËPO').map(repo => repo.fullName)).toEqual([
      'acme/repo-1',
    ]);
    expect(foldForSearchSpy).toHaveBeenCalledTimes(1);
    expect(foldForSearchSpy).toHaveBeenCalledWith('RËPO');

    // Manually constructed options without a precomputed name keep working by
    // folding the full name on demand.
    foldForSearchSpy.mockClear();
    const manual = [
      { platform: 'github' as const, fullName: 'Acme/Manual', private: false },
      { platform: 'gitlab' as const, fullName: 'Acme/Other', private: false },
    ];
    expect(filterRepositoryOptions(manual, 'manual').map(repo => repo.fullName)).toEqual([
      'Acme/Manual',
    ]);
    expect(foldForSearchSpy).toHaveBeenCalledTimes(3);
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
