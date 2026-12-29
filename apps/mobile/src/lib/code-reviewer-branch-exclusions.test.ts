import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { describe, expect, it, vi } from 'vitest';

import { type ConfigPatch } from '@/lib/code-reviewer-config';

import {
  branchesForRepository,
  decideBranchExclusionAdd,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  repositoryExcludedBaseBranchesHandlers,
  upsertRepositoryExcludedBaseBranches,
} from './code-reviewer-branch-exclusions';

function branches(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `branch-${index}`);
}

describe('decideBranchExclusionAdd', () => {
  it('trims accepted branch names', () => {
    expect(
      decideBranchExclusionAdd({
        value: '  release  ',
        scope: 'global',
        existingBranches: [],
        repositoryEntryCount: 0,
      })
    ).toEqual({ accepted: true, branch: 'release' });
  });

  it('treats blank input as a silent no-op', () => {
    expect(
      decideBranchExclusionAdd({
        value: '   ',
        scope: 'global',
        existingBranches: [],
        repositoryEntryCount: 0,
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('treats a duplicate after trimming as a silent no-op, case-sensitively', () => {
    expect(
      decideBranchExclusionAdd({
        value: '  develop ',
        scope: 'repository',
        existingBranches: ['develop'],
        repositoryEntryCount: 1,
      })
    ).toEqual({ accepted: false, silent: true });
    expect(
      decideBranchExclusionAdd({
        value: 'Develop',
        scope: 'repository',
        existingBranches: ['develop'],
        repositoryEntryCount: 1,
      })
    ).toEqual({ accepted: true, branch: 'Develop' });
  });

  it('rejects whitespace, control characters and overlong branch names', () => {
    for (const value of ['feature branch', 'feat\ture', 'feat\u0000ure', 'a'.repeat(256)]) {
      expect(
        decideBranchExclusionAdd({
          value,
          scope: 'global',
          existingBranches: [],
          repositoryEntryCount: 0,
        })
      ).toEqual({ accepted: false, silent: false, failure: 'invalid' });
    }
    expect(
      decideBranchExclusionAdd({
        value: 'a'.repeat(255),
        scope: 'global',
        existingBranches: [],
        repositoryEntryCount: 0,
      })
    ).toEqual({ accepted: true, branch: 'a'.repeat(255) });
  });

  it('enforces the owner-wide branch cap', () => {
    expect(
      decideBranchExclusionAdd({
        value: 'new-branch',
        scope: 'global',
        existingBranches: branches(MAX_EXCLUDED_BASE_BRANCHES),
        repositoryEntryCount: 0,
      })
    ).toEqual({ accepted: false, silent: false, failure: 'globalLimit' });
  });

  it('enforces the per-repository branch cap', () => {
    expect(
      decideBranchExclusionAdd({
        value: 'new-branch',
        scope: 'repository',
        existingBranches: branches(MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY),
        repositoryEntryCount: 1,
      })
    ).toEqual({ accepted: false, silent: false, failure: 'repositoryBranchLimit' });
  });

  it('enforces the repository entry cap only when adding a new entry', () => {
    expect(
      decideBranchExclusionAdd({
        value: 'new-branch',
        scope: 'repository',
        existingBranches: [],
        createsRepositoryEntry: true,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: false, silent: false, failure: 'repositoryLimit' });
    expect(
      decideBranchExclusionAdd({
        value: 'new-branch',
        scope: 'repository',
        existingBranches: ['develop'],
        createsRepositoryEntry: false,
        repositoryEntryCount: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      })
    ).toEqual({ accepted: true, branch: 'new-branch' });
  });
});

describe('repository skip-branch entries', () => {
  const entries: RepositoryExcludedBaseBranchesInput[] = [
    { repositoryId: 17, repoFullName: 'acme/api', branches: ['develop'] },
    { repositoryId: '17', repoFullName: 'acme/string-id', branches: ['main'] },
    { repositoryId: 23, repoFullName: 'acme/web', branches: ['release'] },
  ];

  it('matches repository ids by exact typed value', () => {
    expect(branchesForRepository(entries, 17)).toEqual(['develop']);
    expect(branchesForRepository(entries, '17')).toEqual(['main']);
    expect(branchesForRepository(entries, 999)).toEqual([]);
  });

  it('upserts one repository and preserves every other entry verbatim', () => {
    const next = upsertRepositoryExcludedBaseBranches(
      entries,
      { repositoryId: 17, repoFullName: 'acme/api' },
      ['develop', 'staging']
    );

    expect(next).toEqual([
      { repositoryId: 17, repoFullName: 'acme/api', branches: ['develop', 'staging'] },
      { repositoryId: '17', repoFullName: 'acme/string-id', branches: ['main'] },
      { repositoryId: 23, repoFullName: 'acme/web', branches: ['release'] },
    ]);
  });

  it('adds a new repository entry', () => {
    expect(
      upsertRepositoryExcludedBaseBranches(
        entries,
        { repositoryId: 31, repoFullName: 'acme/docs' },
        ['docs']
      )
    ).toEqual([...entries, { repositoryId: 31, repoFullName: 'acme/docs', branches: ['docs'] }]);
  });

  it('omits a repository entry when its branch list becomes empty', () => {
    const next = upsertRepositoryExcludedBaseBranches(
      entries,
      { repositoryId: 17, repoFullName: 'acme/api' },
      []
    );

    expect(next).toEqual([
      { repositoryId: '17', repoFullName: 'acme/string-id', branches: ['main'] },
      { repositoryId: 23, repoFullName: 'acme/web', branches: ['release'] },
    ]);
    expect(next.some(entry => entry.repositoryId === 17)).toBe(false);
  });

  it('saves updated and cleared entries through the handlers', () => {
    const save = vi.fn<(patch: ConfigPatch) => void>();
    const { setBranches, clear } = repositoryExcludedBaseBranchesHandlers(entries, save);

    setBranches(17, 'acme/api', ['develop', 'staging']);
    expect(save).toHaveBeenLastCalledWith({
      repositoryExcludedBaseBranches: [
        { repositoryId: 17, repoFullName: 'acme/api', branches: ['develop', 'staging'] },
        { repositoryId: '17', repoFullName: 'acme/string-id', branches: ['main'] },
        { repositoryId: 23, repoFullName: 'acme/web', branches: ['release'] },
      ],
    });

    clear(17, 'acme/api');
    expect(save).toHaveBeenLastCalledWith({
      repositoryExcludedBaseBranches: [
        { repositoryId: '17', repoFullName: 'acme/string-id', branches: ['main'] },
        { repositoryId: 23, repoFullName: 'acme/web', branches: ['release'] },
      ],
    });
  });
});
