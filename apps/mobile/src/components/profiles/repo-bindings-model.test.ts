import { describe, expect, it, vi } from 'vitest';

import { foldForSearch } from '@/i18n/fold-for-search';

import {
  bindingsForProfile,
  filterRepositoryOptions,
  mergeRepositoryOptions,
  repoPlatformBadge,
  repositoryOptionKey,
  selectRepoPickerView,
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
