import {
  buildRepositoryOverrideCards,
  buildRepositoryOverridePayload,
  mergeRepositoryBranchEntries,
  repositorySelectionChanged,
  withCurrentRepositoryNames,
} from './repository-override-cards';

const GLOBAL_MODEL = 'anthropic/claude-sonnet-4';

const picker = [
  { id: 1, full_name: 'acme/api' },
  { id: 2, full_name: 'acme/web' },
];

const baseOptions = {
  repositories: picker,
  reviewAllRepositories: false,
  selectedRepositoryIds: [1],
  repositoriesLoaded: true,
} as const;

describe('buildRepositoryOverrideCards', () => {
  it('merges every saved list into one card per repository', () => {
    const cards = buildRepositoryOverrideCards(
      {
        modelOverrides: [{ repositoryId: 1, repoFullName: 'acme/api' }],
        branchEntries: [{ repositoryId: 1, repoFullName: 'acme/api' }],
        councilRepositoryIds: [1, 2],
        drafts: [],
      },
      baseOptions
    );

    expect(cards).toEqual([
      {
        repositoryId: 1,
        repoFullName: 'acme/api',
        availability: 'available',
        inScope: true,
      },
      {
        repositoryId: 2,
        repoFullName: 'acme/web',
        availability: 'available',
        inScope: false,
      },
    ]);
  });

  it('keeps a card when its repository leaves the review scope', () => {
    const sources = {
      modelOverrides: [{ repositoryId: 2, repoFullName: 'acme/web' }],
      branchEntries: [],
      councilRepositoryIds: [],
      drafts: [],
    };

    const inScope = buildRepositoryOverrideCards(sources, {
      ...baseOptions,
      selectedRepositoryIds: [1, 2],
    });
    const outOfScope = buildRepositoryOverrideCards(sources, {
      ...baseOptions,
      selectedRepositoryIds: [1],
    });

    expect(inScope.map(card => card.inScope)).toEqual([true]);
    expect(outOfScope.map(card => card.inScope)).toEqual([false]);
  });

  it('treats every repository as in scope when all repositories are reviewed', () => {
    const cards = buildRepositoryOverrideCards(
      {
        modelOverrides: [],
        branchEntries: [{ repositoryId: 2, repoFullName: 'acme/web' }],
        councilRepositoryIds: [],
        drafts: [],
      },
      { ...baseOptions, reviewAllRepositories: true, selectedRepositoryIds: [] }
    );

    expect(cards).toEqual([
      {
        repositoryId: 2,
        repoFullName: 'acme/web',
        availability: 'available',
        inScope: true,
      },
    ]);
  });

  it('marks a saved repository that the picker no longer offers as unavailable', () => {
    const sources = {
      modelOverrides: [{ repositoryId: 99, repoFullName: 'acme/removed' }],
      branchEntries: [],
      councilRepositoryIds: [],
      drafts: [],
    };

    expect(buildRepositoryOverrideCards(sources, baseOptions)[0]).toMatchObject({
      repoFullName: 'acme/removed',
      availability: 'unavailable',
    });

    expect(
      buildRepositoryOverrideCards(sources, { ...baseOptions, repositoriesLoaded: false })[0]
    ).toMatchObject({ availability: 'unknown' });
  });

  it('uses the current picker name for a renamed repository', () => {
    const cards = buildRepositoryOverrideCards(
      {
        modelOverrides: [{ repositoryId: 1, repoFullName: 'acme/old-name' }],
        branchEntries: [],
        councilRepositoryIds: [],
        drafts: [],
      },
      baseOptions
    );

    expect(cards[0]?.repoFullName).toBe('acme/api');
  });

  it('shows an added repository and keeps number and string IDs apart', () => {
    const cards = buildRepositoryOverrideCards(
      {
        modelOverrides: [{ repositoryId: 17, repoFullName: 'acme/numeric' }],
        branchEntries: [],
        councilRepositoryIds: ['17'],
        drafts: [{ repositoryId: 2, repoFullName: 'acme/web' }],
      },
      { ...baseOptions, repositories: [...picker, { id: 17, full_name: 'acme/numeric' }] }
    );

    expect(cards.map(card => [card.repositoryId, card.inScope])).toEqual([
      [17, false],
      [2, false],
      ['17', false],
    ]);

    const stringIdCard = cards.find(card => card.repositoryId === '17');
    expect(stringIdCard?.repoFullName).toBe('Repository 17');
  });
});

describe('repositorySelectionChanged', () => {
  it('ignores order', () => {
    expect(repositorySelectionChanged([2, 1], [1, 2])).toBe(false);
  });

  it('reports an added or removed repository', () => {
    expect(repositorySelectionChanged([1], [1, 2])).toBe(true);
    expect(repositorySelectionChanged([1, 2], [1])).toBe(true);
  });

  it('keeps the repository ID type', () => {
    expect(repositorySelectionChanged([17], ['17'])).toBe(true);
  });
});

describe('mergeRepositoryBranchEntries', () => {
  it('keeps every branch when several saved entries name one repository', () => {
    const merged = mergeRepositoryBranchEntries([
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] },
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['hotfix', 'release'] },
    ]);

    expect(merged).toEqual([
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['release', 'hotfix'] },
    ]);
  });

  it('keeps number and string repository IDs apart', () => {
    const merged = mergeRepositoryBranchEntries<number | string>([
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['hotfix'] },
    ]);

    expect(merged.map(entry => [entry.repositoryId, entry.branches])).toEqual([
      [17, ['release']],
      ['17', ['hotfix']],
    ]);
  });
});

describe('withCurrentRepositoryNames', () => {
  it('stores a saved override under the renamed repository name', () => {
    const entries = [
      { repositoryId: 1, repoFullName: 'acme/old-name', modelSlug: GLOBAL_MODEL },
      { repositoryId: 2, repoFullName: 'acme/web', modelSlug: GLOBAL_MODEL },
    ];

    expect(withCurrentRepositoryNames(entries, picker)).toEqual([
      { repositoryId: 1, repoFullName: 'acme/api', modelSlug: GLOBAL_MODEL },
      { repositoryId: 2, repoFullName: 'acme/web', modelSlug: GLOBAL_MODEL },
    ]);
  });

  it('keeps the stored name when the provider list does not offer the repository', () => {
    const entries = [{ repositoryId: 99, repoFullName: 'acme/removed', branches: ['release'] }];

    expect(withCurrentRepositoryNames(entries, picker)).toEqual(entries);
    expect(withCurrentRepositoryNames(entries, [])).toEqual(entries);
  });

  it('keeps number and string repository IDs apart', () => {
    const entries = [
      { repositoryId: 17, repoFullName: 'acme/old' },
      { repositoryId: '17', repoFullName: 'acme/old' },
    ];

    expect(
      withCurrentRepositoryNames(entries, [...picker, { id: 17, full_name: 'acme/numeric' }])
    ).toEqual([
      { repositoryId: 17, repoFullName: 'acme/numeric' },
      { repositoryId: '17', repoFullName: 'acme/old' },
    ]);
  });
});

describe('buildRepositoryOverridePayload', () => {
  const savedOverride = {
    repositoryId: 1,
    repoFullName: 'acme/api',
    modelSlug: GLOBAL_MODEL,
    thinkingEffort: 'high',
  };

  it('submits saved settings and ignores an added card with no setting', () => {
    const payload = buildRepositoryOverridePayload({
      modelOverrides: [savedOverride],
      branchEntries: [],
      councilEnabledRepositoryIds: [],
      includeCouncil: true,
    });

    expect(payload).toEqual({
      repositoryModelOverrides: [savedOverride],
      repositoryExcludedBaseBranches: [],
      councilEnabledRepositoryIds: [],
    });
  });

  it('keeps the saved settings unchanged when the review scope changes', () => {
    const payload = buildRepositoryOverridePayload({
      modelOverrides: [savedOverride],
      branchEntries: [{ repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] }],
      councilEnabledRepositoryIds: [1],
      includeCouncil: true,
    });

    expect(payload).toEqual({
      repositoryModelOverrides: [savedOverride],
      repositoryExcludedBaseBranches: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] },
      ],
      councilEnabledRepositoryIds: [1],
    });
  });

  it('drops an empty branch entry', () => {
    const payload = buildRepositoryOverridePayload({
      modelOverrides: [],
      branchEntries: [{ repositoryId: 1, repoFullName: 'acme/api', branches: [] }],
      councilEnabledRepositoryIds: [],
      includeCouncil: true,
    });

    expect(payload.repositoryExcludedBaseBranches).toEqual([]);
  });

  it('saves the union of duplicate branch entries for one repository', () => {
    const payload = buildRepositoryOverridePayload({
      modelOverrides: [],
      branchEntries: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] },
        { repositoryId: 1, repoFullName: 'acme/old-name', branches: ['hotfix'] },
        { repositoryId: 2, repoFullName: 'acme/web', branches: [] },
      ],
      councilEnabledRepositoryIds: [],
      includeCouncil: true,
    });

    expect(payload.repositoryExcludedBaseBranches).toEqual([
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['release', 'hotfix'] },
    ]);
  });

  it('omits council opt-ins when the council UI is unavailable', () => {
    const payload = buildRepositoryOverridePayload({
      modelOverrides: [],
      branchEntries: [],
      councilEnabledRepositoryIds: [1, 2],
      includeCouncil: false,
    });

    expect(payload.councilEnabledRepositoryIds).toEqual([]);
  });

  it('dedupes entries by typed repository ID', () => {
    const payload = buildRepositoryOverridePayload<number | string>({
      modelOverrides: [savedOverride, { ...savedOverride, modelSlug: 'acme/other' }],
      branchEntries: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] },
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['release'] },
      ],
      councilEnabledRepositoryIds: [1, '1'],
      includeCouncil: true,
    });

    expect(payload.repositoryModelOverrides).toHaveLength(1);
    expect(payload.repositoryModelOverrides[0]?.modelSlug).toBe(GLOBAL_MODEL);
    expect(payload.repositoryExcludedBaseBranches).toHaveLength(1);
    expect(payload.councilEnabledRepositoryIds).toEqual([1, '1']);
  });
});
