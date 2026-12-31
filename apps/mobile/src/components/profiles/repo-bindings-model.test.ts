import { describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';

import {
  appendRepositoryPages,
  filterRepositoryOptions,
  mergeRepositoryOptions,
  PROFILE_REPO_PINS_PAGE_SIZE,
  repoPlatformBadge,
  repositoryOptionKey,
  selectRepoPickerView,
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

describe('appendRepositoryPages', () => {
  const page = (fullNames: string[]) => ({
    repositories: fullNames.map(fullName => ({ fullName, private: false })),
  });

  it('appends late provider pages below rows already rendered', () => {
    const githubPage0 = page(['acme/gh-0']);
    const gitlabPage0 = page(['acme/gl-0']);
    const firstPage = appendRepositoryPages(null, [githubPage0], [gitlabPage0]);
    expect(firstPage.repositories.map(repo => repo.fullName)).toEqual(['acme/gh-0', 'acme/gl-0']);

    const gitlabPage1 = page(['acme/gl-1']);
    const withGitlabNext = appendRepositoryPages(
      firstPage,
      [githubPage0],
      [gitlabPage0, gitlabPage1]
    );
    expect(withGitlabNext.repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-1',
    ]);

    const githubPage1 = page(['acme/gh-1']);
    const withLateGithub = appendRepositoryPages(
      withGitlabNext,
      [githubPage0, githubPage1],
      [gitlabPage0, gitlabPage1]
    );
    expect(withLateGithub.repositories.map(repo => repo.fullName)).toEqual([
      'acme/gh-0',
      'acme/gl-0',
      'acme/gl-1',
      'acme/gh-1',
    ]);
    expect(withLateGithub.repositories[0]).toBe(firstPage.repositories[0]);
    expect(withLateGithub.repositories[2]).toBe(withGitlabNext.repositories[2]);
  });

  it('returns the same state when no page value changed', () => {
    const githubPage0 = page(['acme/gh-0']);
    const first = appendRepositoryPages(null, [githubPage0], []);
    expect(appendRepositoryPages(first, [githubPage0], [])).toBe(first);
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

  it('accepts a readonly snapshot and returns it unchanged for a blank query without copying', () => {
    const snapshot = Object.freeze([...options]) as readonly (typeof options)[number][];
    expect(filterRepositoryOptions(snapshot, '')).toBe(snapshot);
    expect(filterRepositoryOptions(snapshot, '   ')).toBe(snapshot);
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

describe('selectRepoPickerView', () => {
  const succeeded = { isPending: false, isError: false, hasData: true, error: null } as const;
  const pending = { isPending: true, isError: false, hasData: false, error: null } as const;
  const failed = (error: unknown) =>
    ({ isPending: false, isError: true, hasData: false, error }) as const;
  const refetchFailedWithData = (error: unknown) =>
    ({ isPending: false, isError: true, hasData: true, error }) as const;
  const defaultError = { data: { code: 'INTERNAL_SERVER_ERROR' } };

  it('shows the list as soon as one provider succeeds while the sibling is pending', () => {
    expect(selectRepoPickerView({ github: succeeded, gitlab: pending })).toEqual({ kind: 'list' });
    expect(selectRepoPickerView({ github: pending, gitlab: succeeded })).toEqual({ kind: 'list' });
  });

  it('returns the list without inspecting the pending sibling error', () => {
    let errorReads = 0;
    const providerWithTrackedError = {
      isPending: true,
      isError: false,
      hasData: false,
      get error() {
        errorReads += 1;
        return null;
      },
    };
    expect(selectRepoPickerView({ github: succeeded, gitlab: providerWithTrackedError })).toEqual({
      kind: 'list',
    });
    expect(errorReads).toBe(0);
  });

  it('shows the list as soon as one provider succeeds even when the sibling fails', () => {
    expect(selectRepoPickerView({ github: succeeded, gitlab: failed(defaultError) })).toEqual({
      kind: 'list',
    });
    expect(selectRepoPickerView({ github: failed(defaultError), gitlab: succeeded })).toEqual({
      kind: 'list',
    });
  });

  it('treats a provider with cached data as resolved after a failed background refetch', () => {
    expect(
      selectRepoPickerView({
        github: refetchFailedWithData(defaultError),
        gitlab: pending,
      })
    ).toEqual({ kind: 'list' });
    expect(
      selectRepoPickerView({
        github: refetchFailedWithData(defaultError),
        gitlab: failed(defaultError),
      })
    ).toEqual({ kind: 'list' });
  });

  it('shows loading while no provider has succeeded and one is still pending', () => {
    expect(selectRepoPickerView({ github: pending, gitlab: pending })).toEqual({ kind: 'loading' });
    expect(selectRepoPickerView({ github: failed(defaultError), gitlab: pending })).toEqual({
      kind: 'loading',
    });
    expect(selectRepoPickerView({ github: pending, gitlab: failed(defaultError) })).toEqual({
      kind: 'loading',
    });
  });

  it('shows the list when both providers succeeded with no rows', () => {
    expect(selectRepoPickerView({ github: succeeded, gitlab: succeeded })).toEqual({
      kind: 'list',
    });
  });

  it('shows the combined error only when every provider failed', () => {
    const firstRetryable = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'first' } };
    const secondRetryable = { data: { code: 'TIMEOUT', message: 'second' } };
    const terminal = { data: { code: 'FORBIDDEN' } };
    expect(
      selectRepoPickerView({ github: failed(firstRetryable), gitlab: failed(terminal) })
    ).toEqual({
      kind: 'error',
      error: terminal,
    });
    expect(
      selectRepoPickerView({ github: failed(terminal), gitlab: failed(firstRetryable) })
    ).toEqual({
      kind: 'error',
      error: terminal,
    });
    expect(
      selectRepoPickerView({ github: failed(firstRetryable), gitlab: failed(secondRetryable) })
    ).toEqual({
      kind: 'error',
      error: firstRetryable,
    });
  });
});
