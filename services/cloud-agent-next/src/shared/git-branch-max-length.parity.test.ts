import { describe, expect, it, vi } from 'vitest';
import * as canonical from '@kilocode/session-ingest-contracts';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import {
  branchNameSchema as canonicalBranchNameSchema,
  optionalReviewBaseBranchSchema as canonicalOptionalReviewBaseBranchSchema,
} from '@kilocode/app-shared/code-review';
import {
  MAX_GIT_BRANCH_LENGTH as mirrored,
  branchNameSchema as mirroredBranchNameSchema,
  optionalReviewBaseBranchSchema as mirroredOptionalReviewBaseBranchSchema,
} from './git-branch.js';

describe('git branch schema parity', () => {
  const validBranches = [
    'main',
    'release/2.x',
    'feature/alex+metadata@v2,fix=1#manual',
    'a'.repeat(255),
  ];
  const invalidBranches = [
    '',
    'a'.repeat(256),
    '@',
    '--upload-pack=other',
    '-leading-hyphen',
    '/leading-slash',
    'trailing-slash/',
    'trailing-dot.',
    'bad..ref',
    'bad:ref',
    'bad~ref',
    'bad^ref',
    'bad?ref',
    'bad*ref',
    'bad[ref',
    'bad\\ref',
    "bad'ref",
    'feature/@{bad',
    'feature/with space',
    'feature/with\tcontrol',
    'feature/with\u007fcontrol',
    'feature.lock',
    'feature/.hidden',
    '.hidden',
  ];

  it.each(validBranches)('accepts valid branch %j in both mirrors', branch => {
    expect(mirroredBranchNameSchema.safeParse(branch).success).toBe(
      canonicalBranchNameSchema.safeParse(branch).success
    );
    expect(mirroredOptionalReviewBaseBranchSchema.safeParse(branch)).toEqual(
      canonicalOptionalReviewBaseBranchSchema.safeParse(branch)
    );
  });

  it.each(invalidBranches)('rejects invalid branch %j in both schemas', branch => {
    expect(mirroredBranchNameSchema.safeParse(branch).success).toBe(
      canonicalBranchNameSchema.safeParse(branch).success
    );
    expect(mirroredBranchNameSchema.safeParse(branch).success).toBe(false);
    expect(mirroredOptionalReviewBaseBranchSchema.safeParse(branch)).toEqual(
      canonicalOptionalReviewBaseBranchSchema.safeParse(branch)
    );
    expect(mirroredOptionalReviewBaseBranchSchema.parse(branch)).toBeUndefined();
  });

  it.each(['HEAD', 'refs/heads/main', 'refs/pull/24/head', 'refs/merge-requests/7/head'])(
    'rejects no-branch review base %j in both optional schemas',
    branch => {
      expect(mirroredBranchNameSchema.safeParse(branch).success).toBe(true);
      expect(canonicalBranchNameSchema.safeParse(branch).success).toBe(true);
      expect(mirroredOptionalReviewBaseBranchSchema.safeParse(branch)).toEqual(
        canonicalOptionalReviewBaseBranchSchema.safeParse(branch)
      );
      expect(mirroredOptionalReviewBaseBranchSchema.parse(branch)).toBeUndefined();
    }
  );

  it('accepts optional review base values consistently in both schemas', () => {
    for (const input of ['main', 'release/2.x', undefined, '', 42, 'HEAD', 'refs/heads/main']) {
      expect(mirroredOptionalReviewBaseBranchSchema.safeParse(input)).toEqual(
        canonicalOptionalReviewBaseBranchSchema.safeParse(input)
      );
    }
  });
});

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
