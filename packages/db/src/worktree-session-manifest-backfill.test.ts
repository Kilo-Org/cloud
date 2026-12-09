import type { WorktreeSessionManifestEntry } from '@kilocode/session-ingest-contracts';
import {
  classifyHostedPrecreate,
  emptyReconciliationSummary,
  mergeWorktreeSessionManifest,
  reconcileHostedRoot,
  runHostedReconciliation,
  sameSessionManifest,
  summarizeHostedReconciliation,
  type HostedRootCandidate,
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
    summarizeHostedReconciliation(summary, 'skipped_deleted');
    summarizeHostedReconciliation(summary, 'failed', 'source_conflict');
    summarizeHostedReconciliation(summary, 'failed', 'source_conflict');
    summarizeHostedReconciliation(summary, 'failed');
    expect(summary).toEqual({
      scanned: 7,
      created: 1,
      adopted: 1,
      alreadyHosted: 1,
      skippedDeleted: 1,
      failed: 3,
      failures: { source_conflict: 2, unknown: 1 },
    });
  });
});

const root: HostedRootCandidate = {
  sessionId: first.sessionId,
  kiloUserId: 'oauth/backfill-owner',
  organizationId: null,
  cloudAgentSessionId: first.cloudAgentSessionId,
  title: null,
  createdOnPlatform: 'cloud-agent-web',
  lastActivityAt: null,
};

describe('reconcileHostedRoot', () => {
  function hooks() {
    const calls: string[] = [];
    return {
      calls,
      recordObligation: async () => {
        calls.push('record');
      },
      clearObligation: async () => {
        calls.push('clear');
      },
    };
  }

  it('never adopts a root deleted before the Session Sync call', async () => {
    const calls: string[] = [];
    const result = await reconcileHostedRoot({
      ...root,
      ...hooks(),
      readLiveness: async () => 'deleted',
      precreate: async () => {
        calls.push('precreate');
        return { ok: true, created: true, adopted: false };
      },
      deleteHosted: async () => ({ ok: true }),
    });
    expect(result).toEqual({ outcome: 'skipped_deleted' });
    expect(calls).toEqual([]);
  });

  it('compensates an adoption when the root is deleted during the call', async () => {
    const callLog: string[] = [];
    let live: 'live' | 'deleted' = 'live';
    const result = await reconcileHostedRoot({
      ...root,
      recordObligation: async () => void callLog.push('record'),
      clearObligation: async () => void callLog.push('clear'),
      readLiveness: async () => live,
      precreate: async () => {
        callLog.push('precreate');
        live = 'deleted';
        return { ok: true, created: false, adopted: true };
      },
      deleteHosted: async () => {
        callLog.push('delete');
        return { ok: true };
      },
    });
    expect(result).toEqual({ outcome: 'skipped_deleted' });
    expect(callLog).toEqual(['record', 'precreate', 'delete', 'clear']);
  });

  it('compensates an uncertain precreate on a root deleted meanwhile', async () => {
    const callLog: string[] = [];
    let live: 'live' | 'deleted' = 'live';
    const result = await reconcileHostedRoot({
      ...root,
      recordObligation: async () => void callLog.push('record'),
      clearObligation: async () => void callLog.push('clear'),
      readLiveness: async () => live,
      precreate: async () => {
        callLog.push('precreate');
        live = 'deleted';
        return { ok: false, code: 'transport_error' };
      },
      deleteHosted: async () => {
        callLog.push('delete');
        return { ok: true };
      },
    });
    // A lost reply may have committed the adoption, so the exact tombstone still runs.
    expect(result).toEqual({ outcome: 'skipped_deleted' });
    expect(callLog).toEqual(['record', 'precreate', 'delete', 'clear']);
  });

  it('keeps the obligation when compensation fails, and stops on an expired token', async () => {
    let live: 'live' | 'deleted' = 'live';
    const failed = await reconcileHostedRoot({
      ...root,
      recordObligation: async () => undefined,
      clearObligation: async () => {
        throw new Error('a failed compensation must not clear its obligation');
      },
      readLiveness: async () => live,
      precreate: async () => {
        live = 'deleted';
        return { ok: true, created: true, adopted: false };
      },
      deleteHosted: async () => ({ ok: false, code: '500:internal_error' }),
    });
    expect(failed).toEqual({
      outcome: 'failed',
      failureCode: 'deletion_compensation_failed:500:internal_error',
    });

    let liveAfterRefusal: 'live' | 'deleted' = 'live';
    const expired = await reconcileHostedRoot({
      ...root,
      recordObligation: async () => undefined,
      clearObligation: async () => undefined,
      readLiveness: async () => liveAfterRefusal,
      precreate: async () => {
        liveAfterRefusal = 'deleted';
        return { ok: false, code: '401:invalid_token', authRefused: true };
      },
      deleteHosted: async () => ({ ok: true }),
    });
    expect(expired).toEqual({
      outcome: 'failed',
      failureCode: '401:invalid_token',
      authRefused: true,
    });
  });

  it('skips session_deleted without a compensating delete', async () => {
    let live: 'live' | 'deleted' = 'live';
    const calls: string[] = [];
    await expect(
      reconcileHostedRoot({
        ...root,
        recordObligation: async () => void calls.push('record'),
        clearObligation: async () => void calls.push('clear'),
        readLiveness: async () => live,
        precreate: async () => {
          live = 'deleted';
          return { ok: false, code: '410:session_deleted' };
        },
        deleteHosted: async () => {
          calls.push('delete');
          return { ok: true };
        },
      })
    ).resolves.toEqual({ outcome: 'skipped_deleted' });
    expect(calls).toEqual(['record', 'clear']);
  });

  it('keeps a live refusal as a failure and clears its obligation', async () => {
    const calls: string[] = [];
    await expect(
      reconcileHostedRoot({
        ...root,
        recordObligation: async () => void calls.push('record'),
        clearObligation: async () => void calls.push('clear'),
        readLiveness: async () => 'live',
        precreate: async () => ({ ok: false, code: '409:source_conflict' }),
        deleteHosted: async () => ({ ok: true }),
      })
    ).resolves.toEqual({ outcome: 'failed', failureCode: '409:source_conflict' });
    expect(calls).toEqual(['record', 'clear']);
  });
});

describe('runHostedReconciliation', () => {
  const rows: HostedRootCandidate[] = [
    root,
    { ...root, sessionId: second.sessionId, cloudAgentSessionId: second.cloudAgentSessionId },
    {
      ...root,
      sessionId: 'ses_33333333333333333333333333',
      cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
    },
  ];
  const page =
    (source: HostedRootCandidate[]) =>
    async (after: { sessionId: string } | null, limit: number): Promise<HostedRootCandidate[]> => {
      const start =
        after === null ? 0 : source.findIndex(row => row.sessionId === after.sessionId) + 1;
      return source.slice(start, start + limit);
    };

  it('stops at the row bound and resumes after the last processed row', async () => {
    const seen: string[] = [];
    const run = await runHostedReconciliation({
      batchSize: 2,
      maxRows: 2,
      readPage: page(rows),
      reconcile: async row => {
        seen.push(row.sessionId);
        return { outcome: 'already_hosted' };
      },
    });
    expect(run.stop).toBe('max_rows');
    expect(run.summary.alreadyHosted).toBe(2);
    expect(run.nextCursor).toEqual({ sessionId: rows[1]!.sessionId, kiloUserId: root.kiloUserId });

    const resumed = await runHostedReconciliation({
      batchSize: 2,
      startAfter: run.nextCursor,
      readPage: page(rows),
      reconcile: async row => {
        seen.push(row.sessionId);
        return { outcome: 'created' };
      },
    });
    expect(resumed.stop).toBe('complete');
    expect(seen).toEqual(rows.map(row => row.sessionId));
  });

  it('stops before the refused row so a fresh token retries it', async () => {
    const run = await runHostedReconciliation({
      batchSize: 2,
      readPage: page(rows),
      reconcile: async row =>
        row.sessionId === rows[1]!.sessionId
          ? { outcome: 'failed', failureCode: '401:invalid_token', authRefused: true }
          : { outcome: 'created' },
    });
    expect(run.stop).toBe('auth_refused');
    expect(run.summary.scanned).toBe(1);
    expect(run.nextCursor).toEqual({ sessionId: rows[0]!.sessionId, kiloUserId: root.kiloUserId });
  });
});
