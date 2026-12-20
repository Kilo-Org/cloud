import { type RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';

import {
  decideBranchExclusionAdd,
  excludedBranchIssueKey,
  MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  removeExcludedBranch,
  repositoryExcludedBranches,
  setRepositoryExcludedBranches,
  toNumericRepositoryExcludedBaseBranches,
} from './code-reviewer-skip-branches';

describe('decideBranchExclusionAdd', () => {
  it('trims a valid branch name and appends it', () => {
    expect(decideBranchExclusionAdd(['main'], '  release  ')).toEqual({
      status: 'added',
      values: ['main', 'release'],
    });
  });

  it('rejects whitespace and duplicate names without changing the list', () => {
    // Both rules guard a save the server would refuse; bypassing either would
    // return `added` with an invalid or duplicated branch.
    expect(decideBranchExclusionAdd(['main'], 'feature branch')).toEqual({
      status: 'invalid',
      reason: 'whitespace',
      values: ['main'],
    });
    expect(decideBranchExclusionAdd(['main'], 'main')).toEqual({
      status: 'duplicate',
      values: ['main'],
    });
  });

  it('keeps duplicate detection exact and case-sensitive', () => {
    expect(decideBranchExclusionAdd(['main'], 'Main')).toEqual({
      status: 'added',
      values: ['main', 'Main'],
    });
  });

  it('rejects empty, overlong and control-character names', () => {
    expect(decideBranchExclusionAdd([], '   ')).toEqual({
      status: 'invalid',
      reason: 'empty',
      values: [],
    });
    expect(
      decideBranchExclusionAdd([], 'x'.repeat(MAX_EXCLUDED_BASE_BRANCH_NAME_LENGTH + 1))
    ).toEqual({
      status: 'invalid',
      reason: 'too-long',
      values: [],
    });
    expect(decideBranchExclusionAdd([], 'main\u0007')).toEqual({
      status: 'invalid',
      reason: 'control',
      values: [],
    });
  });

  it('stops at the server list bound', () => {
    const full = Array.from({ length: MAX_EXCLUDED_BASE_BRANCHES }, (_, index) => `b${index}`);
    expect(decideBranchExclusionAdd(full, 'overflow')).toEqual({
      status: 'limit',
      max: MAX_EXCLUDED_BASE_BRANCHES,
      values: full,
    });
  });

  it('maps each issue to its localized copy key', () => {
    expect(excludedBranchIssueKey('empty')).toBe('codeReviewer.skipBranches.invalidEmpty');
    expect(excludedBranchIssueKey('too-long')).toBe('codeReviewer.skipBranches.invalidTooLong');
    expect(excludedBranchIssueKey('whitespace')).toBe(
      'codeReviewer.skipBranches.invalidWhitespace'
    );
    expect(excludedBranchIssueKey('control')).toBe('codeReviewer.skipBranches.invalidControl');
  });
});

describe('per-repository skip branches', () => {
  const entries: RepositoryExcludedBaseBranchesInput[] = [
    { repositoryId: 1, repoFullName: 'acme/api', branches: ['main', 'develop'] },
    { repositoryId: 'uuid-2', repoFullName: 'acme/web', branches: ['release'] },
  ];

  it('removes branch names with exact matching', () => {
    expect(removeExcludedBranch(['main', 'Main'], 'main')).toEqual(['Main']);
  });

  it('reads one repository list without touching sibling entries', () => {
    expect(repositoryExcludedBranches(entries, 1)).toEqual(['main', 'develop']);
    expect(repositoryExcludedBranches(entries, 'missing')).toEqual([]);
  });

  it('updates an existing entry and preserves sibling identities', () => {
    const next = setRepositoryExcludedBranches(
      entries,
      { repositoryId: 1, repoFullName: 'acme/api' },
      ['main']
    );
    expect(next[0]).toEqual({ repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] });
    expect(next[1]).toBe(entries[1]);
    expect(entries[0]?.branches).toEqual(['main', 'develop']);
  });

  it('omits an entry when its last branch is removed', () => {
    const next = setRepositoryExcludedBranches(
      entries,
      { repositoryId: 1, repoFullName: 'acme/api' },
      []
    );
    expect(next).toEqual([entries[1]]);
    expect(next[0]).toBe(entries[1]);
  });

  it('adds a new repository entry', () => {
    expect(
      setRepositoryExcludedBranches(entries, { repositoryId: 3, repoFullName: 'acme/cli' }, [
        'main',
      ])
    ).toEqual([...entries, { repositoryId: 3, repoFullName: 'acme/cli', branches: ['main'] }]);
  });

  it('enforces the per-repository and total repository bounds', () => {
    const tooManyBranches = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY + 1 },
      (_, index) => `b${index}`
    );
    expect(
      setRepositoryExcludedBranches(
        entries,
        { repositoryId: 1, repoFullName: 'acme/api' },
        tooManyBranches
      )
    ).toEqual(entries);

    const full = Array.from({ length: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES }, (_, index) => ({
      repositoryId: index + 1,
      repoFullName: `acme/repo-${index + 1}`,
      branches: ['main'],
    }));
    expect(
      setRepositoryExcludedBranches(full, { repositoryId: 9999, repoFullName: 'acme/extra' }, [
        'main',
      ])
    ).toHaveLength(MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES);
  });

  it('narrows only numeric repository ids for personal saves', () => {
    expect(toNumericRepositoryExcludedBaseBranches(entries)).toEqual([
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['main', 'develop'] },
    ]);
  });
});
