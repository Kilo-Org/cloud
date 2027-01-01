import { describe, expect, it } from 'vitest';

import {
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from './excluded-branches';

describe('ExcludedBaseBranchNameSchema', () => {
  it('trims surrounding whitespace', () => {
    expect(ExcludedBaseBranchNameSchema.parse('  release  ')).toBe('release');
  });

  it.each(['', '   ', 'a'.repeat(256), 'release candidate', 'release\u0007'])(
    'rejects invalid branch name %j',
    value => {
      expect(ExcludedBaseBranchNameSchema.safeParse(value).success).toBe(false);
    }
  );

  it('accepts a 255-character branch name', () => {
    expect(ExcludedBaseBranchNameSchema.parse('a'.repeat(255))).toBe('a'.repeat(255));
  });
});

describe('excluded base branch caps', () => {
  it('exposes the shared list limits', () => {
    expect(MAX_EXCLUDED_BASE_BRANCHES).toBe(100);
    expect(MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY).toBe(100);
    expect(MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES).toBe(1_000);
  });
});
