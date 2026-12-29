import { describe, expect, it } from 'vitest';

import {
  decideGlobalExcludedBranchAdd,
  decideRepositoryExcludedBranchAdd,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  repositoryExcludedBranchesForRepository,
  upsertRepositoryExcludedBranches,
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

describe('decideRepositoryExcludedBranchAdd', () => {
  it('treats blank and whitespace-only input as a silent no-op', () => {
    expect(decideRepositoryExcludedBranchAdd({ value: '', existingBranches: [] })).toEqual({
      accepted: false,
      silent: true,
    });
    expect(decideRepositoryExcludedBranchAdd({ value: ' \t ', existingBranches: [] })).toEqual({
      accepted: false,
      silent: true,
    });
  });

  it('trims surrounding whitespace before accepting', () => {
    expect(
      decideRepositoryExcludedBranchAdd({ value: '  release  ', existingBranches: [] })
    ).toEqual({ accepted: true, branch: 'release' });
  });

  it('rejects names with interior whitespace or control characters', () => {
    expect(
      decideRepositoryExcludedBranchAdd({ value: 'release candidate', existingBranches: [] })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
    expect(
      decideRepositoryExcludedBranchAdd({ value: 'release\u0007', existingBranches: [] })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('rejects names longer than 255 characters', () => {
    expect(
      decideRepositoryExcludedBranchAdd({
        value: 'a'.repeat(255),
        existingBranches: [],
      })
    ).toEqual({ accepted: true, branch: 'a'.repeat(255) });
    expect(
      decideRepositoryExcludedBranchAdd({
        value: 'a'.repeat(256),
        existingBranches: [],
      })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('treats an exact case-sensitive duplicate as a silent no-op and accepts different casing', () => {
    expect(
      decideRepositoryExcludedBranchAdd({ value: ' release ', existingBranches: ['release'] })
    ).toEqual({ accepted: false, silent: true });
    expect(
      decideRepositoryExcludedBranchAdd({ value: 'Release', existingBranches: ['release'] })
    ).toEqual({ accepted: true, branch: 'Release' });
  });

  it('caps the per-repository list at 100 entries', () => {
    const atCap = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY },
      (_, index) => `b${index}`
    );
    expect(
      decideRepositoryExcludedBranchAdd({ value: 'another', existingBranches: atCap })
    ).toEqual({ accepted: false, silent: false, error: 'limit' });
    expect(
      decideRepositoryExcludedBranchAdd({
        value: 'another',
        existingBranches: atCap.slice(0, -1),
      })
    ).toEqual({ accepted: true, branch: 'another' });
  });

  it('still treats a duplicate at the cap as silent before the limit error', () => {
    const atCap = Array.from(
      { length: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY },
      (_, index) => `b${index}`
    );
    expect(decideRepositoryExcludedBranchAdd({ value: 'b0', existingBranches: atCap })).toEqual({
      accepted: false,
      silent: true,
    });
  });
});

describe('repositoryExcludedBranchesForRepository', () => {
  it('matches by exact typed repository id', () => {
    const entries = [
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['production'] },
    ];
    expect(repositoryExcludedBranchesForRepository(entries, 17)).toEqual(['release']);
    expect(repositoryExcludedBranchesForRepository(entries, '17')).toEqual(['production']);
    expect(repositoryExcludedBranchesForRepository(entries, 99)).toEqual([]);
  });

  it('unions branches from duplicate stored entries for the same repository', () => {
    const entries = [
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['production'] },
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release', 'develop'] },
    ];
    expect(repositoryExcludedBranchesForRepository(entries, 17)).toEqual(['release', 'develop']);
    expect(repositoryExcludedBranchesForRepository(entries, '17')).toEqual(['production']);
  });
});

describe('upsertRepositoryExcludedBranches', () => {
  it('replaces one repository entry while preserving the others', () => {
    const entries = [
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] },
      { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
    ];
    expect(
      upsertRepositoryExcludedBranches(entries, {
        repositoryId: 1,
        repoFullName: 'acme/api',
        branches: ['release', 'develop'],
      })
    ).toEqual({
      entries: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['release', 'develop'] },
        { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
      ],
      limitReached: false,
    });
  });

  it('keeps exact typed ids distinct when updating', () => {
    const entries = [
      { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
      { repositoryId: '17', repoFullName: 'acme/string', branches: ['main'] },
    ];
    expect(
      upsertRepositoryExcludedBranches(entries, {
        repositoryId: '17',
        repoFullName: 'acme/string',
        branches: ['production'],
      })
    ).toEqual({
      entries: [
        { repositoryId: 17, repoFullName: 'acme/numeric', branches: ['release'] },
        { repositoryId: '17', repoFullName: 'acme/string', branches: ['production'] },
      ],
      limitReached: false,
    });
  });

  it('collapses duplicate stored entries and unions their branches before replacing', () => {
    const entries = [
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] },
      { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['release', 'main'] },
      { repositoryId: '2', repoFullName: 'acme/web', branches: ['develop'] },
    ];
    expect(
      upsertRepositoryExcludedBranches(entries, {
        repositoryId: 1,
        repoFullName: 'acme/api',
        branches: ['develop'],
      })
    ).toEqual({
      entries: [
        { repositoryId: 1, repoFullName: 'acme/api', branches: ['develop'] },
        { repositoryId: '2', repoFullName: 'acme/web', branches: ['release', 'develop'] },
      ],
      limitReached: false,
    });
  });

  it('removes every duplicate entry when the repository is cleared', () => {
    const entries = [
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] },
      { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['develop'] },
    ];
    expect(
      upsertRepositoryExcludedBranches(entries, {
        repositoryId: 1,
        repoFullName: 'acme/api',
        branches: [],
      })
    ).toEqual({
      entries: [{ repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] }],
      limitReached: false,
    });
  });

  it('adds a new repository entry and removes an entry cleared to no branches', () => {
    const entries = [
      { repositoryId: 1, repoFullName: 'acme/api', branches: ['main'] },
      { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
    ];
    const added = upsertRepositoryExcludedBranches(entries, {
      repositoryId: 3,
      repoFullName: 'acme/docs',
      branches: ['main'],
    });
    expect(added).toEqual({
      entries: [...entries, { repositoryId: 3, repoFullName: 'acme/docs', branches: ['main'] }],
      limitReached: false,
    });
    expect(
      upsertRepositoryExcludedBranches(added.entries, {
        repositoryId: 1,
        repoFullName: 'acme/api',
        branches: [],
      })
    ).toEqual({
      entries: [
        { repositoryId: '2', repoFullName: 'acme/web', branches: ['release'] },
        { repositoryId: 3, repoFullName: 'acme/docs', branches: ['main'] },
      ],
      limitReached: false,
    });
  });

  it('does not grow past the per-owner repository entry cap', () => {
    const entries = Array.from({ length: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES }, (_, index) => ({
      repositoryId: index,
      repoFullName: `acme/repo-${index}`,
      branches: ['main'],
    }));
    expect(
      upsertRepositoryExcludedBranches(entries, {
        repositoryId: 'new',
        repoFullName: 'acme/new',
        branches: ['main'],
      })
    ).toEqual({ entries, limitReached: true });
  });
});
