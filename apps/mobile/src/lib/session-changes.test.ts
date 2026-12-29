import { describe, expect, it } from 'vitest';

import {
  formatSessionChangesBaseBranch,
  getSessionChangesComparisonMeta,
  type SessionDiffFile,
  sessionDiffFileToPrReviewFile,
} from '@/lib/session-changes';

const patch = ['diff --git a/a.ts b/a.ts', '@@ -1 +1 @@', '-old', '+new'].join('\n');

function file(overrides: Partial<SessionDiffFile> = {}): SessionDiffFile {
  return { file: 'src/a.ts', patch, additions: 1, deletions: 1, ...overrides };
}

describe('sessionDiffFileToPrReviewFile', () => {
  it('maps deleted to the PR vocabulary and a missing status to modified', () => {
    expect(sessionDiffFileToPrReviewFile(file({ status: 'deleted' })).status).toBe('removed');
    expect(sessionDiffFileToPrReviewFile(file({ status: 'added' })).status).toBe('added');
    expect(sessionDiffFileToPrReviewFile(file({ status: 'modified' })).status).toBe('modified');
    expect(
      sessionDiffFileToPrReviewFile(
        file({ status: 'custom' } as unknown as Partial<SessionDiffFile>)
      ).status
    ).toBe('custom');
    expect(sessionDiffFileToPrReviewFile(file()).status).toBe('modified');
  });

  it('keeps a text patch and marks an empty (binary) patch missing', () => {
    expect(sessionDiffFileToPrReviewFile(file())).toMatchObject({
      path: 'src/a.ts',
      previousPath: null,
      patch,
      patchMissing: false,
    });
    expect(
      sessionDiffFileToPrReviewFile(file({ patch: '', additions: 0, deletions: 0 }))
    ).toMatchObject({ patch: null, patchMissing: true });
  });
});

describe('formatSessionChangesBaseBranch', () => {
  it('strips only a leading remote-tracking prefix and preserves nested branch segments', () => {
    expect(formatSessionChangesBaseBranch('refs/remotes/origin/feature/a')).toBe('feature/a');
    expect(formatSessionChangesBaseBranch('refs/remotes/upstream/release/next')).toBe(
      'release/next'
    );
    expect(formatSessionChangesBaseBranch('feature/a')).toBe('feature/a');
    expect(formatSessionChangesBaseBranch('origin/topic')).toBe('origin/topic');
  });
});

describe('getSessionChangesComparisonMeta', () => {
  it('reads a formatted base branch and the fallback refs from a snapshot', () => {
    expect(
      getSessionChangesComparisonMeta({
        comparison: {
          baseRef: 'refs/remotes/origin/feature/a',
          baseRefFallback: { requested: 'release/old', used: 'main' },
        },
      })
    ).toEqual({
      baseRef: 'feature/a',
      repositoryCount: null,
      baseRefFallback: { requested: 'release/old', used: 'main' },
    });
  });

  it('uses the repository count for multi-repository captures', () => {
    expect(
      getSessionChangesComparisonMeta({
        comparison: { baseRef: 'main' },
        repositories: [{ path: 'api' }, { path: 'web' }, { path: '' }],
      })
    ).toEqual({
      baseRef: 'main',
      repositoryCount: 3,
      baseRefFallback: null,
    });
    expect(
      getSessionChangesComparisonMeta({
        comparison: { baseRef: 'main' },
        repositories: [{ path: '' }],
      }).repositoryCount
    ).toBeNull();
  });

  it('omits anything unavailable from older or partial snapshots', () => {
    expect(getSessionChangesComparisonMeta(null)).toEqual({
      baseRef: null,
      repositoryCount: null,
      baseRefFallback: null,
    });
    expect(
      getSessionChangesComparisonMeta({
        comparison: { baseRef: 'main', baseRefFallback: { requested: '', used: 'main' } },
        repositories: 'missing',
      })
    ).toEqual({
      baseRef: 'main',
      repositoryCount: null,
      baseRefFallback: null,
    });
    expect(getSessionChangesComparisonMeta({ repositories: [] })).toEqual({
      baseRef: null,
      repositoryCount: null,
      baseRefFallback: null,
    });
  });
});
