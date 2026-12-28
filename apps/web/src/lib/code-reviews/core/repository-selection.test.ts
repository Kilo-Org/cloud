import {
  configAllowsGitLabProject,
  configSelectedGitLabProjectIds,
  parseLegacyGitLabProjectId,
  repositorySelectionKey,
  resolveRepositorySelection,
} from './repository-selection';

describe('parseLegacyGitLabProjectId', () => {
  it.each([42, '42', 1, '1', Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)])(
    'accepts positive safe integer or canonical decimal string %p',
    value => {
      expect(parseLegacyGitLabProjectId(value)).toBe(Number(value));
    }
  );

  it.each([
    '',
    '0',
    '042',
    ' 42',
    '42 ',
    '-1',
    -1,
    0,
    1.5,
    '1.5',
    'abc',
    '1e3',
    Number.MAX_SAFE_INTEGER + 1,
    String(Number.MAX_SAFE_INTEGER + 1),
    null,
    undefined,
    {},
  ])('rejects %p', value => {
    expect(parseLegacyGitLabProjectId(value)).toBeNull();
  });
});

describe('configSelectedGitLabProjectIds', () => {
  it('unions selected and manually added repositories, including canonical decimal strings', () => {
    expect(
      configSelectedGitLabProjectIds({
        repository_selection_mode: 'selected',
        selected_repository_ids: [42, '43'],
        manually_added_repositories: [{ id: '44' }, { id: 45 }],
      })
    ).toEqual([42, 43, 44, 45]);
  });

  it('ignores legacy mode all or an omitted mode instead of treating it as a wildcard', () => {
    expect(
      configSelectedGitLabProjectIds({
        repository_selection_mode: 'all',
        selected_repository_ids: ['42'],
        manually_added_repositories: [{ id: '43' }],
      })
    ).toEqual([42, 43]);
    expect(
      configSelectedGitLabProjectIds({
        selected_repository_ids: ['42'],
      })
    ).toEqual([42]);
    expect(
      configSelectedGitLabProjectIds({
        repository_selection_mode: 'invalid',
        selected_repository_ids: [42],
      })
    ).toEqual([42]);
  });

  it('ignores invalid entries without dropping valid siblings', () => {
    expect(
      configSelectedGitLabProjectIds({
        selected_repository_ids: ['', '042', 42, null, {}, '43'],
        manually_added_repositories: [null, { id: 'bad' }, { id: '44' }, { id: -1 }],
      })
    ).toEqual([42, 43, 44]);
  });

  it('deduplicates ids across both lists and tolerates malformed lists', () => {
    expect(
      configSelectedGitLabProjectIds({
        selected_repository_ids: [42, '42'],
        manually_added_repositories: [{ id: 42 }, { id: '42' }],
      })
    ).toEqual([42]);
    expect(
      configSelectedGitLabProjectIds({
        selected_repository_ids: '42',
        manually_added_repositories: [{ id: '43' }],
      })
    ).toEqual([43]);
    expect(configSelectedGitLabProjectIds(null)).toEqual([]);
  });
});

describe('configAllowsGitLabProject', () => {
  it('allows an explicitly selected project or one in the allowlist, never a legacy wildcard', () => {
    const legacyAll = {
      repository_selection_mode: 'all',
      selected_repository_ids: ['42'],
      manually_added_repositories: [{ id: '43' }],
    };
    expect(configAllowsGitLabProject(legacyAll, true, 99)).toBe(true);
    expect(configAllowsGitLabProject(legacyAll, false, 42)).toBe(true);
    expect(configAllowsGitLabProject(legacyAll, false, 43)).toBe(true);
    expect(configAllowsGitLabProject(legacyAll, false, 44)).toBe(false);
  });
});

describe('resolveRepositorySelection', () => {
  it('resolves GitLab through the canonical allowlist regardless of stored mode', () => {
    for (const mode of ['all', undefined, 'invalid']) {
      const resolved = resolveRepositorySelection(
        {
          ...(mode === undefined ? {} : { repository_selection_mode: mode }),
          selected_repository_ids: ['42'],
          manually_added_repositories: [{ id: '43' }],
        },
        'gitlab'
      );
      expect(resolved).toEqual({
        kind: 'selected',
        repositoryKeys: new Set(['42', '43']),
      });
    }
  });

  it('matches GitHub and Bitbucket repository ids by exact value and type', () => {
    const github = resolveRepositorySelection(
      { repository_selection_mode: 'selected', selected_repository_ids: [17, '18'] },
      'github'
    );
    expect(github).toEqual({
      kind: 'selected',
      repositoryKeys: new Set(['n:17', 's:18']),
    });
    expect(
      github?.kind === 'selected' &&
        github.repositoryKeys.has(repositorySelectionKey('github', '17')!)
    ).toBe(false);

    const bitbucket = resolveRepositorySelection(
      { repository_selection_mode: 'selected', selected_repository_ids: ['uuid-1'] },
      'bitbucket'
    );
    expect(bitbucket).toEqual({
      kind: 'selected',
      repositoryKeys: new Set(['s:uuid-1']),
    });
  });

  it('treats GitHub all or omitted as all, and keeps Bitbucket selected-only', () => {
    expect(resolveRepositorySelection({ repository_selection_mode: 'all' }, 'github')).toEqual({
      kind: 'all',
    });
    expect(resolveRepositorySelection({}, 'github')).toEqual({ kind: 'all' });
    expect(
      resolveRepositorySelection({ repository_selection_mode: 'all' }, 'bitbucket')
    ).toBeNull();
    expect(resolveRepositorySelection({}, 'bitbucket')).toBeNull();
    expect(
      resolveRepositorySelection({ repository_selection_mode: 'invalid' }, 'github')
    ).toBeNull();
    expect(
      resolveRepositorySelection({ repository_selection_mode: 'invalid' }, 'bitbucket')
    ).toBeNull();
  });
});
