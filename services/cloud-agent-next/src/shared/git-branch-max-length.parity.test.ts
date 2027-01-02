import { describe, expect, it, vi } from 'vitest';
import * as canonical from '@kilocode/session-ingest-contracts';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import * as workerAuthority from '@kilocode/worker-utils/cloud-agent-authority';
import { branchNameSchema, MAX_GIT_BRANCH_LENGTH as mirrored } from './git-branch.js';

describe('git branch max length parity', () => {
  it('keeps the wrapper-safe mirror equal to the canonical constant', () => {
    expect(mirrored).toBe(canonical.MAX_GIT_BRANCH_LENGTH);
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

describe('git branch validation parity', () => {
  const cases = [
    { branch: 'feature/alex+metadata@v2,fix=1#manual', valid: true },
    { branch: 'release/v1.2.3', valid: true },
    { branch: 'a'.repeat(255), valid: true },
    { branch: '', valid: false },
    { branch: 'a'.repeat(256), valid: false },
    { branch: '@', valid: false },
    { branch: '-leading-dash', valid: false },
    { branch: '/leading-slash', valid: false },
    { branch: 'trailing-slash/', valid: false },
    { branch: 'trailing-dot.', valid: false },
    { branch: 'double..dot', valid: false },
    { branch: 'double//slash', valid: false },
    { branch: 'at@{brace', valid: false },
    { branch: 'feature/unsafe space', valid: false },
    { branch: 'feature/del\u007fchar', valid: false },
    { branch: 'feature/unsafe~tilde', valid: false },
    { branch: 'feature/unsafe^caret', valid: false },
    { branch: 'feature/unsafe:colon', valid: false },
    { branch: 'feature/unsafe?question', valid: false },
    { branch: 'feature/unsafe*star', valid: false },
    { branch: 'feature/unsafe[bracket', valid: false },
    { branch: 'feature/unsafe\\backslash', valid: false },
    { branch: "feature/unsafe'quote", valid: false },
    { branch: 'feature/.hidden', valid: false },
    { branch: 'feature/name.lock', valid: false },
  ];

  it.each(cases)('matches the canonical validator for $branch', ({ branch, valid }) => {
    expect(branchNameSchema.safeParse(branch).success).toBe(valid);
    expect(workerAuthority.shellSafeGitBranchNameSchema.safeParse(branch).success).toBe(valid);
    expect(branchNameSchema.safeParse(branch).success).toBe(
      workerAuthority.shellSafeGitBranchNameSchema.safeParse(branch).success
    );
  });
});
