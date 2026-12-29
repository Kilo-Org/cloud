/* eslint-disable max-lines -- validation and per-repository handler contracts stay with their unit suite */
import { describe, expect, it } from 'vitest';

import { type ConfigPatch } from './code-reviewer-config';
import {
  decideExcludedBranchAdd,
  decideGlobalExcludedBranchAdd,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  mergeOverridableAndExcludedRepositories,
  repositoryExcludedBranchesHandlers,
} from './code-reviewer-excluded-branches';

describe('decideGlobalExcludedBranchAdd', () => {
  it('treats blank and whitespace-only input as a silent no-op', () => {
    expect(decideGlobalExcludedBranchAdd({ value: '', existingBranches: [] })).toEqual({
      accepted: false,
      silent: true,
    });
    expect(decideGlobalExcludedBranchAdd({ value: '   \t ', existingBranches: [] })).toEqual({
      accepted: false,
      silent: true,
    });
  });

  it('trims surrounding whitespace before accepting', () => {
    expect(decideGlobalExcludedBranchAdd({ value: '  release  ', existingBranches: [] })).toEqual({
      accepted: true,
      branch: 'release',
    });
  });

  it('rejects names with interior whitespace', () => {
    expect(
      decideGlobalExcludedBranchAdd({ value: 'release candidate', existingBranches: [] })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('rejects names containing control characters', () => {
    expect(decideGlobalExcludedBranchAdd({ value: 'release\u0007', existingBranches: [] })).toEqual(
      { accepted: false, silent: false, error: 'invalid' }
    );
  });

  it('rejects names longer than 255 characters', () => {
    expect(decideGlobalExcludedBranchAdd({ value: 'a'.repeat(255), existingBranches: [] })).toEqual(
      { accepted: true, branch: 'a'.repeat(255) }
    );
    expect(decideGlobalExcludedBranchAdd({ value: 'a'.repeat(256), existingBranches: [] })).toEqual(
      { accepted: false, silent: false, error: 'invalid' }
    );
  });

  it('treats an exact case-sensitive duplicate (after trim) as a silent no-op', () => {
    expect(
      decideGlobalExcludedBranchAdd({ value: ' release ', existingBranches: ['release'] })
    ).toEqual({ accepted: false, silent: true });
  });

  it('accepts a differently cased branch name', () => {
    expect(
      decideGlobalExcludedBranchAdd({ value: 'Release', existingBranches: ['release'] })
    ).toEqual({ accepted: true, branch: 'Release' });
  });

  it('caps the list at 100 entries', () => {
    const atCap = Array.from({ length: MAX_EXCLUDED_BASE_BRANCHES }, (_, index) => `b${index}`);
    expect(decideGlobalExcludedBranchAdd({ value: 'another', existingBranches: atCap })).toEqual({
      accepted: false,
      silent: false,
      error: 'limit',
    });
    expect(
      decideGlobalExcludedBranchAdd({
        value: 'another',
        existingBranches: atCap.slice(0, -1),
      })
    ).toEqual({ accepted: true, branch: 'another' });
  });

  it('still treats a duplicate at the cap as silent before the limit error', () => {
    const atCap = Array.from({ length: MAX_EXCLUDED_BASE_BRANCHES }, (_, index) => `b${index}`);
    expect(decideGlobalExcludedBranchAdd({ value: 'b0', existingBranches: atCap })).toEqual({
      accepted: false,
      silent: true,
    });
  });
});

describe('decideExcludedBranchAdd', () => {
  const atRepositoryBranchCap = Array.from(
    { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY },
    (_, index) => `b${index}`
  );

  it('validates the name before checking repository limits', () => {
    expect(
      decideExcludedBranchAdd({
        value: 'bad branch',
        scope: 'repository',
        existingBranches: atRepositoryBranchCap,
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('treats blank and duplicate repository branches as silent before the limits', () => {
    expect(
      decideExcludedBranchAdd({
        value: '   ',
        scope: 'repository',
        existingBranches: atRepositoryBranchCap,
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: false, silent: true });
    expect(
      decideExcludedBranchAdd({
        value: 'b0',
        scope: 'repository',
        existingBranches: atRepositoryBranchCap,
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('caps each repository list at 100 branches', () => {
    expect(
      decideExcludedBranchAdd({
        value: 'another',
        scope: 'repository',
        existingBranches: atRepositoryBranchCap,
        createsRepositoryEntry: false,
        repositoryEntryCount: 1,
      })
    ).toEqual({ accepted: false, silent: false, error: 'limit' });
    expect(
      decideExcludedBranchAdd({
        value: 'another',
        scope: 'repository',
        existingBranches: atRepositoryBranchCap.slice(0, -1),
        createsRepositoryEntry: false,
        repositoryEntryCount: 1,
      })
    ).toEqual({ accepted: true, branch: 'another' });
  });

  it('caps new repository entries at 1000 when the first branch is added', () => {
    expect(
      decideExcludedBranchAdd({
        value: 'release',
        scope: 'repository',
        existingBranches: [],
        createsRepositoryEntry: true,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: false, silent: false, error: 'limit' });
    expect(
      decideExcludedBranchAdd({
        value: 'release',
        scope: 'repository',
        existingBranches: [],
        createsRepositoryEntry: true,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES - 1,
      })
    ).toEqual({ accepted: true, branch: 'release' });
  });

  it('does not enforce the repository-entry cap for an existing repository entry', () => {
    expect(
      decideExcludedBranchAdd({
        value: 'develop',
        scope: 'repository',
        existingBranches: ['release'],
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: true, branch: 'develop' });
  });
});

describe('repositoryExcludedBranchesHandlers', () => {
  function setup(initial: Parameters<typeof repositoryExcludedBranchesHandlers>[0]) {
    const saves: ConfigPatch[] = [];
    const handlers = repositoryExcludedBranchesHandlers(initial, patch => {
      saves.push(patch);
    });
    return { handlers, saves };
  }

  it('adds a new repository entry while preserving existing entries', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
    ]);

    handlers.add(18, 'acme/docs', 'develop');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
          { repositoryId: 18, repoFullName: 'acme/docs', branches: ['develop'] },
        ],
      },
    ]);
  });

  it('keeps exact typed repository ids distinct and refreshes the live display name', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/stale', branches: ['develop'] },
    ]);

    handlers.add('17', 'acme/string-live', 'hotfix');

    const saved = saves[0]?.repositoryExcludedBaseBranches ?? [];
    expect(saved).toEqual([
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string-live', branches: ['develop', 'hotfix'] },
    ]);
  });

  it('drops a repository entry when removing its last branch', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
      { repositoryId: 18, repoFullName: 'acme/docs', branches: ['develop'] },
    ]);

    handlers.remove(17, 'acme/api', 'release');

    const saved = saves[0]?.repositoryExcludedBaseBranches ?? [];
    expect(saved).toEqual([{ repositoryId: 18, repoFullName: 'acme/docs', branches: ['develop'] }]);
    expect(saved.some(entry => entry.repositoryId === 17)).toBe(false);
  });

  it('keeps the entry when other branches remain after a removal', () => {
    const { handlers, saves } = setup([
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['release', 'production'] },
    ]);

    handlers.remove('17', 'acme/string-live', 'release');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          { repositoryId: '17', repoFullName: 'acme/string-live', branches: ['production'] },
        ],
      },
    ]);
  });

  it('does not duplicate an existing branch and still refreshes the display name', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/stale', branches: ['release'] },
    ]);

    handlers.add(17, 'acme/live', 'release');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/live', branches: ['release'] },
        ],
      },
    ]);
  });

  it('normalizes duplicate repository entries and drops empty entries before saving', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/stale', branches: ['release'] },
      { repositoryId: 18, repoFullName: 'acme/empty', branches: [] },
      { repositoryId: 17, repoFullName: 'acme/live', branches: ['release', 'develop'] },
    ]);

    handlers.add(17, 'acme/live', 'hotfix');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          {
            repositoryId: 17,
            repoFullName: 'acme/live',
            branches: ['release', 'develop', 'hotfix'],
          },
        ],
      },
    ]);
  });

  it('keeps the branches of duplicate entries when removing one branch', () => {
    const { handlers, saves } = setup([
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['develop'] },
    ]);

    handlers.remove(17, 'acme/api', 'release');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/api', branches: ['develop'] },
        ],
      },
    ]);
  });

  it('drops an empty legacy entry and normalizes unrelated duplicates on any edit', () => {
    const { handlers, saves } = setup([
      { repositoryId: 'legacy-empty', repoFullName: 'acme/empty', branches: [] },
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
    ]);

    handlers.add('legacy-empty', 'acme/empty', 'main');

    expect(saves).toEqual([
      {
        repositoryExcludedBaseBranches: [
          { repositoryId: 17, repoFullName: 'acme/api', branches: ['release'] },
          { repositoryId: 'legacy-empty', repoFullName: 'acme/empty', branches: ['main'] },
        ],
      },
    ]);
  });
});

describe('mergeOverridableAndExcludedRepositories', () => {
  it('keeps saved entries visible when deselected and uses live provider names', () => {
    const merged = mergeOverridableAndExcludedRepositories(
      [{ id: 17, fullName: 'acme/api' }],
      [
        { repositoryId: '17', repoFullName: 'acme/stale', branches: ['release'] },
        { repositoryId: 99, repoFullName: 'acme/saved-only', branches: ['develop'] },
      ],
      [
        { id: 17, fullName: 'acme/api-live' },
        { id: '17', fullName: 'acme/string-live' },
      ]
    );

    expect(merged).toEqual([
      { id: 17, fullName: 'acme/api-live' },
      { id: '17', fullName: 'acme/string-live' },
      { id: 99, fullName: 'acme/saved-only' },
    ]);
  });

  it('includes every saved entry in all-repositories mode without duplicating typed ids', () => {
    const merged = mergeOverridableAndExcludedRepositories(
      [
        { id: 1, fullName: 'acme/one' },
        { id: '1', fullName: 'acme/one-string' },
      ],
      [
        { repositoryId: 1, repoFullName: 'acme/stale', branches: ['release'] },
        { repositoryId: 2, repoFullName: 'acme/two', branches: ['develop'] },
      ]
    );

    expect(merged).toEqual([
      { id: 1, fullName: 'acme/one' },
      { id: '1', fullName: 'acme/one-string' },
      { id: 2, fullName: 'acme/two' },
    ]);
  });
});
