import { describe, expect, it, vi } from 'vitest';
import * as canonical from '@kilocode/session-ingest-contracts';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import {
  branchNameSchema as mirroredBranchNameSchema,
  isValidGitBranchName as mirroredIsValidGitBranchName,
  MAX_GIT_BRANCH_LENGTH as mirrored,
} from './git-branch.js';

describe('git branch max length parity', () => {
  it('keeps the wrapper-safe mirror equal to the canonical constant', () => {
    expect(mirrored).toBe(canonical.MAX_GIT_BRANCH_LENGTH);
  });

  it('keeps wrapper-safe branch validation equal to the canonical contract', () => {
    const samples = [
      'feature/child',
      '-x',
      'feature/a..b',
      'feature/@{bad',
      "feature/unsafe'quote",
      '',
      'b'.repeat(256),
      'HEAD',
      'refs/heads/main',
      '@',
    ];
    for (const sample of samples) {
      expect(mirroredIsValidGitBranchName(sample, { rejectApostrophe: true })).toBe(
        canonical.isValidGitBranchName(sample, { rejectApostrophe: true })
      );
      expect(mirroredBranchNameSchema.safeParse(sample).success).toBe(
        canonical.branchNameSchema.safeParse(sample).success
      );
    }
  });

  it('enforces the shared constant in the consolidated v1 repository schema', async () => {
    const sentinel = 8;
    expect(sentinel).not.toBe(canonical.MAX_GIT_BRANCH_LENGTH);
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
