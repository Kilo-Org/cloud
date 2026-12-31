import { MAX_EXCLUDED_BASE_BRANCHES } from '@kilocode/app-shared/code-review';
import { describe, expect, it, vi } from 'vitest';

import { decideGlobalExcludedBranchAdd } from './code-reviewer-excluded-branches';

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

  it('follows the shared schema and limit from @kilocode/app-shared/code-review', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/code-review', () => ({
      ExcludedBaseBranchNameSchema: {
        safeParse: (value: string) =>
          value === 'blocked'
            ? { success: false as const, error: new Error('blocked') }
            : { success: true as const, data: value },
      },
      MAX_EXCLUDED_BASE_BRANCHES: 1,
    }));
    try {
      const { decideGlobalExcludedBranchAdd: decide } =
        await import('./code-reviewer-excluded-branches');
      expect(decide({ value: 'blocked', existingBranches: [] })).toEqual({
        accepted: false,
        silent: false,
        error: 'invalid',
      });
      expect(decide({ value: 'next', existingBranches: ['first'] })).toEqual({
        accepted: false,
        silent: false,
        error: 'limit',
      });
    } finally {
      vi.doUnmock('@kilocode/app-shared/code-review');
      vi.resetModules();
    }
  });
});
