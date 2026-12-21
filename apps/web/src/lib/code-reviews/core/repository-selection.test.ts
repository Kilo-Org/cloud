import {
  configAllowsGitLabProject,
  configSelectedGitLabProjectIds,
  parseLegacyGitLabProjectId,
  parseRepositorySelection,
  selectionAllowsRepository,
} from './repository-selection';

describe('parseLegacyGitLabProjectId', () => {
  it('admits positive safe integers and canonical decimal strings only', () => {
    expect(parseLegacyGitLabProjectId(42)).toBe(42);
    expect(parseLegacyGitLabProjectId('42')).toBe(42);
    expect(parseLegacyGitLabProjectId('0')).toBeNull();
    expect(parseLegacyGitLabProjectId(0)).toBeNull();
    expect(parseLegacyGitLabProjectId(-7)).toBeNull();
    expect(parseLegacyGitLabProjectId('042')).toBeNull();
    expect(parseLegacyGitLabProjectId('4.2')).toBeNull();
    expect(parseLegacyGitLabProjectId('abc')).toBeNull();
    expect(parseLegacyGitLabProjectId({ id: 42 })).toBeNull();
  });
});

describe('GitLab repository selection', () => {
  it('unions selected and manually added ids entry by entry', () => {
    const config = {
      repository_selection_mode: 'selected',
      selected_repository_ids: [42, '43', '', { id: 99 }, 42],
      manually_added_repositories: [{ id: '44' }, { id: 45 }, { id: '' }, { name: 'no id' }],
    };

    expect(configSelectedGitLabProjectIds(config)).toEqual([42, 43, 44, 45]);
  });

  it('never treats legacy all mode as a wildcard', () => {
    const config = {
      repository_selection_mode: 'all',
      selected_repository_ids: [42],
      manually_added_repositories: [{ id: '43' }],
    };

    expect(configAllowsGitLabProject(config, false, 42)).toBe(true);
    expect(configAllowsGitLabProject(config, false, 43)).toBe(true);
    expect(configAllowsGitLabProject(config, false, 44)).toBe(false);

    const selection = parseRepositorySelection(config, 'gitlab');
    expect(selection.kind).toBe('selected');
    expect(selectionAllowsRepository(selection, 42)).toBe(true);
    expect(selectionAllowsRepository(selection, 43)).toBe(true);
    expect(selectionAllowsRepository(selection, 44)).toBe(false);
  });
});

describe('parseRepositorySelection', () => {
  it('keeps GitHub and Bitbucket repository id types exact', () => {
    const github = parseRepositorySelection(
      { repository_selection_mode: 'selected', selected_repository_ids: [17] },
      'github'
    );
    expect(github.kind).toBe('selected');
    expect(selectionAllowsRepository(github, 17)).toBe(true);
    expect(selectionAllowsRepository(github, '17')).toBe(false);

    const bitbucket = parseRepositorySelection(
      {
        repository_selection_mode: 'selected',
        selected_repository_ids: ['22222222-2222-4222-8222-222222222222'],
      },
      'bitbucket'
    );
    expect(bitbucket.kind).toBe('selected');
    expect(selectionAllowsRepository(bitbucket, '22222222-2222-4222-8222-222222222222')).toBe(true);
    expect(selectionAllowsRepository(bitbucket, 17)).toBe(false);
  });

  it('treats absent or all mode as unrestricted for GitHub', () => {
    expect(selectionAllowsRepository(parseRepositorySelection({}, 'github'), 17)).toBe(true);
    expect(
      selectionAllowsRepository(
        parseRepositorySelection({ repository_selection_mode: 'all' }, 'github'),
        'uuid'
      )
    ).toBe(true);
  });

  it('fails closed for invalid GitHub selected configurations', () => {
    const invalidSelections = [
      { repository_selection_mode: 'selected' },
      { repository_selection_mode: 'selected', selected_repository_ids: 'not-an-array' },
      { repository_selection_mode: 'selected', selected_repository_ids: [17, null] },
      { repository_selection_mode: 'invalid', selected_repository_ids: [17] },
    ];
    for (const config of invalidSelections) {
      const selection = parseRepositorySelection(config, 'github');
      expect(selection.kind).toBe('invalid');
      expect(selectionAllowsRepository(selection, 17)).toBe(false);
    }
  });

  it('requires selected mode for Bitbucket', () => {
    expect(parseRepositorySelection({}, 'bitbucket').kind).toBe('invalid');
    expect(parseRepositorySelection({ repository_selection_mode: 'all' }, 'bitbucket').kind).toBe(
      'invalid'
    );
    expect(
      parseRepositorySelection(
        { repository_selection_mode: 'selected', selected_repository_ids: [] },
        'bitbucket'
      ).kind
    ).toBe('selected');
  });
});
