import { describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';

import {
  filterRepositoryOptions,
  mergeRepositoryOptions,
  PROFILE_REPO_PINS_PAGE_SIZE,
  repoPlatformBadge,
  repositoryOptionKey,
  visibleRepoBindings,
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
});

describe('visibleRepoBindings', () => {
  const bindings = Array.from({ length: 45 }, (_, index) => ({
    repoFullName: `acme/repo-${index}`,
    platform: 'github',
    profileId: 'p1',
    profileName: 'One',
  }));

  it('returns the first page and reports when more bindings remain', () => {
    const first = visibleRepoBindings(bindings, PROFILE_REPO_PINS_PAGE_SIZE);
    expect(first.visible).toHaveLength(20);
    expect(first.visible[0]?.repoFullName).toBe('acme/repo-0');
    expect(first.visible[19]?.repoFullName).toBe('acme/repo-19');
    expect(first.hasMore).toBe(true);

    const second = visibleRepoBindings(bindings, 40);
    expect(second.visible).toHaveLength(40);
    expect(second.visible[39]?.repoFullName).toBe('acme/repo-39');
    expect(second.hasMore).toBe(true);

    const last = visibleRepoBindings(bindings, 60);
    expect(last.visible).toHaveLength(45);
    expect(last.hasMore).toBe(false);
  });

  it('returns the input array without copying when every binding is visible', () => {
    const page = visibleRepoBindings(bindings, bindings.length);
    expect(page.visible).toBe(bindings);
    expect(page.hasMore).toBe(false);
  });

  it('reads only the visible prefix instead of scanning the full binding list', () => {
    const full = Array.from({ length: 500 }, (_, index) => `acme/repo-${index}`);
    const readIndexes: string[] = [];
    const counted = new Proxy(full, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) {
          readIndexes.push(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const page = visibleRepoBindings(counted, PROFILE_REPO_PINS_PAGE_SIZE);
    expect(page.visible).toHaveLength(20);
    expect(readIndexes).toHaveLength(20);
    expect(readIndexes).not.toContain('20');
  });
});

describe('repoPlatformBadge', () => {
  it('renders GL for GitLab and GH for GitHub and anything unknown', () => {
    expect(repoPlatformBadge('gitlab')).toBe('GL');
    expect(repoPlatformBadge('github')).toBe('GH');
    expect(repoPlatformBadge('bitbucket')).toBe('GH');
  });
});
