import { describe, expect, it, vi } from 'vitest';
import * as canonicalContracts from '@kilocode/session-ingest-contracts';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import {
  branchNameSchema as canonicalBranchNameSchema,
  isValidGitBranchName as canonicalIsValidGitBranchName,
  type GitBranchNameValidationOptions,
} from '@kilocode/worker-utils/cloud-agent-authority';
import {
  branchNameSchema as mirroredBranchNameSchema,
  isValidGitBranchName as mirroredIsValidGitBranchName,
  MAX_GIT_BRANCH_LENGTH as mirrored,
} from './git-branch.js';

describe('git branch max length parity', () => {
  it('keeps the wrapper-safe mirror equal to the canonical constant', () => {
    expect(mirrored).toBe(canonicalContracts.MAX_GIT_BRANCH_LENGTH);
  });

  it('keeps wrapper-safe branch validation equal to the canonical contract', () => {
    const validationCases: readonly {
      sample: string;
      options: GitBranchNameValidationOptions;
      expected: boolean;
    }[] = [
      { sample: 'feature/child', options: {}, expected: true },
      { sample: 'feature/alex+metadata@v2,fix=1#manual', options: {}, expected: true },
      { sample: '', options: {}, expected: false },
      { sample: '@', options: {}, expected: false },
      { sample: '-x', options: {}, expected: false },
      { sample: 'HEAD', options: {}, expected: true },
      { sample: 'HEAD', options: { rejectHead: true }, expected: false },
      { sample: 'refs/heads/main', options: {}, expected: true },
      { sample: 'refs/heads/main', options: { rejectRefsPrefix: true }, expected: false },
      { sample: '+main', options: {}, expected: true },
      { sample: '+main', options: { rejectLeadingPlus: true }, expected: false },
      { sample: "feature/unsafe'quote", options: {}, expected: true },
      { sample: "feature/unsafe'quote", options: { rejectApostrophe: true }, expected: false },
      { sample: 'feature/child', options: { maxLength: 13 }, expected: true },
      { sample: 'feature/child', options: { maxLength: 12 }, expected: false },
      { sample: 'feature/a..b', options: {}, expected: false },
      { sample: 'feature/@{bad', options: {}, expected: false },
      { sample: 'feature//child', options: {}, expected: false },
      { sample: '/feature', options: {}, expected: false },
      { sample: 'feature/', options: {}, expected: false },
      { sample: 'feature/topic.', options: {}, expected: false },
      { sample: '.hidden', options: {}, expected: false },
      { sample: 'feature/.hidden', options: {}, expected: false },
      { sample: 'feature/topic.lock', options: {}, expected: false },
      { sample: 'feature/bad~char', options: {}, expected: false },
      { sample: 'feature/bad^char', options: {}, expected: false },
      { sample: 'feature/bad:char', options: {}, expected: false },
      { sample: 'feature/bad?char', options: {}, expected: false },
      { sample: 'feature/bad*char', options: {}, expected: false },
      { sample: 'feature/bad[char', options: {}, expected: false },
      { sample: 'feature/bad\\char', options: {}, expected: false },
      { sample: 'feature/with space', options: {}, expected: false },
      { sample: 'feature/control\tchar', options: {}, expected: false },
      { sample: 'feature/control\u007fchar', options: {}, expected: false },
      {
        sample: 'feature/child',
        options: {
          maxLength: 13,
          rejectHead: true,
          rejectRefsPrefix: true,
          rejectLeadingPlus: true,
          rejectApostrophe: true,
        },
        expected: true,
      },
    ];
    for (const { sample, options, expected } of validationCases) {
      expect(mirroredIsValidGitBranchName(sample, options), sample).toBe(expected);
      expect(canonicalIsValidGitBranchName(sample, options), sample).toBe(expected);
    }

    const schemaCases: readonly [string, boolean][] = [
      ['feature/child', true],
      ["feature/unsafe'quote", false],
      ['b'.repeat(255), true],
      ['b'.repeat(canonicalContracts.MAX_GIT_BRANCH_LENGTH), false],
    ];
    for (const [sample, expected] of schemaCases) {
      expect(mirroredBranchNameSchema.safeParse(sample).success, sample).toBe(expected);
      expect(canonicalBranchNameSchema.safeParse(sample).success, sample).toBe(expected);
    }
  });

  it('enforces the shared constant in the consolidated v1 repository schema', async () => {
    const sentinel = 8;
    expect(sentinel).not.toBe(canonicalContracts.MAX_GIT_BRANCH_LENGTH);
    vi.resetModules();
    vi.doMock('@kilocode/session-ingest-contracts', async importOriginal => {
      const actual = await importOriginal<typeof SessionIngestContracts>();
      return { ...actual, MAX_GIT_BRANCH_LENGTH: sentinel };
    });
    try {
      const { repositorySchema } = await import('../v1/schemas.js');
      const base = { platform: 'github', fullName: 'owner/name' } as const;
      expect(repositorySchema.safeParse({ ...base, branch: 'a'.repeat(sentinel) }).success).toBe(
        true
      );
      expect(
        repositorySchema.safeParse({ ...base, branch: 'a'.repeat(sentinel + 1) }).success
      ).toBe(false);
    } finally {
      vi.doUnmock('@kilocode/session-ingest-contracts');
      vi.resetModules();
    }
  });
});
