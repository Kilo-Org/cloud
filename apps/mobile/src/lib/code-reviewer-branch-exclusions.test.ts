import { describe, expect, it } from 'vitest';

import {
  branchListsEqual,
  findRepositoryExcludedBranches,
  MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  mergeRepositoryExcludedBranches,
  validateBranchExclusionAdd,
} from './code-reviewer-branch-exclusions';

describe('validateBranchExclusionAdd', () => {
  it('trims surrounding whitespace from an accepted branch name', () => {
    expect(validateBranchExclusionAdd([], '  release/v1.2  ')).toEqual({
      ok: true,
      branch: 'release/v1.2',
    });
  });

  it('rejects blank input after trimming', () => {
    expect(validateBranchExclusionAdd([], '')).toEqual({ ok: false, reason: 'blank' });
    expect(validateBranchExclusionAdd([], '   \t  ')).toEqual({ ok: false, reason: 'blank' });
  });

  it('rejects names longer than 255 characters', () => {
    expect(
      validateBranchExclusionAdd([], 'a'.repeat(MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH))
    ).toEqual({
      ok: true,
      branch: 'a'.repeat(MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH),
    });
    expect(
      validateBranchExclusionAdd([], 'a'.repeat(MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH + 1))
    ).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('rejects internal whitespace and Unicode control characters', () => {
    for (const value of ['main branch', 'main\tbranch', 'main\nbranch', 'main\u0007branch']) {
      expect(validateBranchExclusionAdd([], value)).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('rejects exact case-sensitive duplicates within the repository list', () => {
    expect(validateBranchExclusionAdd(['main'], 'main')).toEqual({
      ok: false,
      reason: 'duplicate',
    });
    expect(validateBranchExclusionAdd(['main'], 'Main')).toEqual({ ok: true, branch: 'Main' });
  });

  it('enforces the 100-branch cap per repository', () => {
    const full = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY },
      (_, index) => `branch-${index}`
    );
    expect(validateBranchExclusionAdd(full, 'overflow')).toEqual({
      ok: false,
      reason: 'branch-limit',
    });
  });

  it('enforces the 1,000-repository cap when creating a new entry, but not when updating one', () => {
    expect(
      validateBranchExclusionAdd([], 'main', {
        createsRepositoryEntry: true,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ ok: false, reason: 'repository-limit' });
    expect(
      validateBranchExclusionAdd([], 'main', {
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ ok: true, branch: 'main' });
    expect(
      validateBranchExclusionAdd([], 'main', {
        createsRepositoryEntry: true,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES - 1,
      })
    ).toEqual({ ok: true, branch: 'main' });
  });
});

describe('findRepositoryExcludedBranches', () => {
  const entries = [
    { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['main'] },
    { repositoryId: '17', repoFullName: 'acme/string', branches: ['release'] },
  ];

  it('matches repository ids by strict value and type equality', () => {
    expect(findRepositoryExcludedBranches(entries, 17)?.repoFullName).toBe('acme/numeric');
    expect(findRepositoryExcludedBranches(entries, '17')?.repoFullName).toBe('acme/string');
    expect(findRepositoryExcludedBranches(entries, 'other')).toBeUndefined();
    expect(findRepositoryExcludedBranches(undefined, 17)).toBeUndefined();
  });
});

describe('mergeRepositoryExcludedBranches', () => {
  const entries = [
    { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['main'] },
    { repositoryId: '17', repoFullName: 'acme/string', branches: ['release'] },
  ];

  it('replaces only the matching repository entry and preserves the rest in order', () => {
    const merged = mergeRepositoryExcludedBranches(entries, {
      repositoryId: 17,
      repoFullName: 'acme/numeric',
      branches: ['main', 'develop'],
    });

    expect(merged).toEqual([
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['main', 'develop'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['release'] },
    ]);
  });

  it('removes the repository entry entirely when its branch list is emptied', () => {
    const merged = mergeRepositoryExcludedBranches(entries, {
      repositoryId: 17,
      repoFullName: 'acme/numeric',
      branches: [],
    });

    expect(merged).toEqual([
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['release'] },
    ]);
    expect(merged.some(entry => entry.branches.length === 0)).toBe(false);
  });

  it('does not accidentally remove a string id when the numeric id is emptied', () => {
    const merged = mergeRepositoryExcludedBranches(entries, {
      repositoryId: 17,
      repoFullName: 'acme/numeric',
      branches: [],
    });

    expect(merged.map(entry => entry.repositoryId)).toEqual(['17']);
  });

  it('appends a new repository entry with a non-empty branch list', () => {
    const merged = mergeRepositoryExcludedBranches(entries, {
      repositoryId: 99,
      repoFullName: 'acme/new',
      branches: ['main'],
    });

    expect(merged).toHaveLength(3);
    expect(merged[2]).toEqual({
      repositoryId: 99,
      repoFullName: 'acme/new',
      branches: ['main'],
    });
  });

  it('ignores an empty list for a repository that has no entry', () => {
    expect(
      mergeRepositoryExcludedBranches(entries, {
        repositoryId: 99,
        repoFullName: 'acme/new',
        branches: [],
      })
    ).toEqual(entries);
  });
});

describe('branchListsEqual', () => {
  it('compares order and values exactly', () => {
    expect(branchListsEqual(['main', 'develop'], ['main', 'develop'])).toBe(true);
    expect(branchListsEqual(['main', 'develop'], ['develop', 'main'])).toBe(false);
    expect(branchListsEqual(['main'], ['main', 'develop'])).toBe(false);
    expect(branchListsEqual(['Main'], ['main'])).toBe(false);
  });
});
