import type { WorktreeSessionManifestEntry } from '@kilocode/session-ingest-contracts';
import {
  classifyHostedPrecreate,
  emptyReconciliationSummary,
  mergeWorktreeSessionManifest,
  sameSessionManifest,
  summarizeHostedReconciliation,
} from './worktree-session-manifest-backfill';

const first: WorktreeSessionManifestEntry = {
  sessionId: 'ses_11111111111111111111111111',
  cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const second: WorktreeSessionManifestEntry = {
  sessionId: 'ses_22222222222222222222222222',
  cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
  createdAt: '2026-01-02T00:00:00.000Z',
};

describe('mergeWorktreeSessionManifest', () => {
  it('adds a missing member and keeps the stored creation order', () => {
    expect(mergeWorktreeSessionManifest([], [second, first])).toEqual([first, second]);
    expect(mergeWorktreeSessionManifest([first], [second])).toEqual([first, second]);
  });

  it('keeps the stored creation time of an existing entry', () => {
    const stored = [{ ...first, createdAt: '2025-12-01T00:00:00.000Z' }];
    expect(mergeWorktreeSessionManifest(stored, [first])).toEqual(stored);
  });

  it('corrects a stored Cloud Agent id from PostgreSQL', () => {
    const stored = [
      {
        ...first,
        cloudAgentSessionId: 'workspace_99999999-9999-4999-8999-999999999999' as const,
      },
    ];
    expect(mergeWorktreeSessionManifest(stored, [first])).toEqual([first]);
  });

  it('never drops an entry the page did not report', () => {
    expect(mergeWorktreeSessionManifest([first, second], [first])).toEqual([first, second]);
  });

  it('is idempotent', () => {
    const once = mergeWorktreeSessionManifest([first], [second]);
    const twice = mergeWorktreeSessionManifest(once, [second]);
    expect(twice).toEqual(once);
    expect(sameSessionManifest(twice, once)).toBe(true);
  });

  it('orders same-instant entries by session id', () => {
    const later = { ...second, createdAt: first.createdAt };
    expect(mergeWorktreeSessionManifest([], [later, first])).toEqual([first, later]);
  });
});

describe('sameSessionManifest', () => {
  it('distinguishes order, values and length', () => {
    expect(sameSessionManifest([first, second], [first, second])).toBe(true);
    expect(sameSessionManifest([first, second], [second, first])).toBe(false);
    expect(sameSessionManifest([first], [first, second])).toBe(false);
    expect(sameSessionManifest([first], [{ ...first, createdAt: second.createdAt }])).toBe(false);
  });
});

describe('classifyHostedPrecreate', () => {
  it('accepts only created, adopted, or neither, and treats every refusal as failed', () => {
    expect(classifyHostedPrecreate({ ok: true, value: { created: true, adopted: false } })).toEqual(
      {
        outcome: 'created',
      }
    );
    expect(classifyHostedPrecreate({ ok: true, value: { created: false, adopted: true } })).toEqual(
      {
        outcome: 'adopted',
      }
    );
    expect(
      classifyHostedPrecreate({ ok: true, value: { created: false, adopted: false } })
    ).toEqual({
      outcome: 'already_hosted',
    });
    expect(classifyHostedPrecreate({ ok: false, code: '409:source_conflict' })).toEqual({
      outcome: 'failed',
      failureCode: '409:source_conflict',
    });
  });
});

describe('summarizeHostedReconciliation', () => {
  it('counts every outcome and groups failures by code', () => {
    const summary = emptyReconciliationSummary();
    summarizeHostedReconciliation(summary, 'created');
    summarizeHostedReconciliation(summary, 'adopted');
    summarizeHostedReconciliation(summary, 'already_hosted');
    summarizeHostedReconciliation(summary, 'failed', 'source_conflict');
    summarizeHostedReconciliation(summary, 'failed', 'source_conflict');
    summarizeHostedReconciliation(summary, 'failed');
    expect(summary).toEqual({
      scanned: 6,
      created: 1,
      adopted: 1,
      alreadyHosted: 1,
      failed: 3,
      failures: { source_conflict: 2, unknown: 1 },
    });
  });
});
