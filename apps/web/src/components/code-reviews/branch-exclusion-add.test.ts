import {
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@kilocode/app-shared/code-review';
import { decideBranchExclusionAdd } from './branch-exclusion-add';

const base = { repositoryEntryCount: 0 } as const;

describe('decideBranchExclusionAdd', () => {
  it('accepts a valid name and applies the trimmed output', () => {
    const decision = decideBranchExclusionAdd({
      ...base,
      value: '  release  ',
      scope: 'global',
      existingBranches: [],
    });
    expect(decision).toEqual({ accepted: true, branch: 'release' });
  });

  it.each([
    ['an internal space', 'ma in'],
    ['a tab', 'main\tbranch'],
    ['a non-whitespace control character', 'main\u0001'],
    ['an over-long name', 'a'.repeat(256)],
  ])('rejects %s with a field error', (_name, value) => {
    const decision = decideBranchExclusionAdd({
      ...base,
      value,
      scope: 'global',
      existingBranches: [],
    });
    expect(decision).toEqual({
      accepted: false,
      silent: false,
      error: 'Use a branch name of 1-255 characters with no whitespace or control characters.',
    });
  });

  it.each([
    { name: 'owner-wide', scope: 'global' as const, createsRepositoryEntry: false },
    { name: 'new repository', scope: 'repository' as const, createsRepositoryEntry: true },
    { name: 'existing repository', scope: 'repository' as const, createsRepositoryEntry: false },
  ])('rejects an invalid name for the $name field', ({ scope, createsRepositoryEntry }) => {
    const decision = decideBranchExclusionAdd({
      repositoryEntryCount: 0,
      value: 'bad name',
      scope,
      existingBranches: createsRepositoryEntry ? [] : ['develop'],
      createsRepositoryEntry,
    });
    expect(decision).toMatchObject({ accepted: false, silent: false });
  });

  it('treats blank or whitespace input as a silent no-op', () => {
    for (const value of ['', '   ']) {
      expect(
        decideBranchExclusionAdd({ ...base, value, scope: 'global', existingBranches: [] })
      ).toEqual({ accepted: false, silent: true });
    }
  });

  it('keeps a duplicate a silent no-op, including one that only differs by trimming', () => {
    expect(
      decideBranchExclusionAdd({
        ...base,
        value: 'main',
        scope: 'global',
        existingBranches: ['main'],
      })
    ).toEqual({ accepted: false, silent: true });
    expect(
      decideBranchExclusionAdd({
        ...base,
        value: ' main ',
        scope: 'global',
        existingBranches: ['main'],
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('rejects a new owner-wide branch at the owner-wide cap', () => {
    const existingBranches = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES },
      (_, index) => `b-${index}`
    );
    expect(
      decideBranchExclusionAdd({
        ...base,
        value: 'one-more',
        scope: 'global',
        existingBranches,
      })
    ).toEqual({
      accepted: false,
      silent: false,
      error: `You can skip up to ${MAX_EXCLUDED_BASE_BRANCHES} branches across all repositories.`,
    });
  });

  it('rejects a new branch at the per-repository cap', () => {
    const existingBranches = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY },
      (_, index) => `b-${index}`
    );
    expect(
      decideBranchExclusionAdd({
        ...base,
        value: 'one-more',
        scope: 'repository',
        existingBranches,
      })
    ).toEqual({
      accepted: false,
      silent: false,
      error: `You can skip up to ${MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY} branches per repository.`,
    });
  });

  it('rejects the first branch of a new repository entry at the entry cap', () => {
    expect(
      decideBranchExclusionAdd({
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
        value: 'main',
        scope: 'repository',
        existingBranches: [],
        createsRepositoryEntry: true,
      })
    ).toEqual({
      accepted: false,
      silent: false,
      error: `You can use Skip branches for up to ${MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES} individual repositories.`,
    });
  });

  it('still accepts a branch for an existing repository entry at the entry cap', () => {
    expect(
      decideBranchExclusionAdd({
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
        value: 'main',
        scope: 'repository',
        existingBranches: ['develop'],
      })
    ).toEqual({ accepted: true, branch: 'main' });
  });
});
