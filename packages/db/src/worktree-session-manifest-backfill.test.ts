import { describe, expect, it } from '@jest/globals';
import {
  worktreeSessionManifestEntriesFromRoots,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { cli_sessions_v2, cloud_agent_worktrees } from './schema';
import {
  backfillWorktreeSessionManifest,
  classifyHostedPrecreate,
  classifyHostedPrecreateFailure,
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

  it('drops extra member properties so the persisted entry stays strict', () => {
    const wide: WorktreeSessionManifestEntry & { unexpected: string } = {
      ...first,
      unexpected: 'drop-me',
    };
    const merged = mergeWorktreeSessionManifest([], [wide]);
    expect(merged).toEqual([first]);
    expect(Object.keys(merged[0] ?? {}).sort()).toEqual([
      'cloudAgentSessionId',
      'createdAt',
      'sessionId',
    ]);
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

describe('worktreeSessionManifestEntriesFromRoots', () => {
  it('converts dates to ISO, coerces an invalid date to the epoch, and rejects bad members', () => {
    expect(
      worktreeSessionManifestEntriesFromRoots([
        {
          sessionId: first.sessionId,
          cloudAgentSessionId: first.cloudAgentSessionId,
          createdAt: 'not-a-date',
        },
      ])
    ).toEqual([{ ...first, createdAt: '1970-01-01T00:00:00.000Z' }]);
    expect(
      worktreeSessionManifestEntriesFromRoots([
        { sessionId: first.sessionId, cloudAgentSessionId: '', createdAt: first.createdAt },
      ])
    ).toBeNull();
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

describe('classifyHostedPrecreateFailure', () => {
  it('stops only on a credential refusal', () => {
    expect(classifyHostedPrecreateFailure({ status: 401, code: 'invalid_token' })).toEqual({
      code: '401:invalid_token',
      authRefused: true,
    });
    // A scope refusal answers 403 too, but a corrected token can retry it.
    expect(classifyHostedPrecreateFailure({ status: 403, code: 'http_error' })).toEqual({
      code: '403:http_error',
      authRefused: true,
    });
    // A row its owner can no longer admit fails; no new credential changes that.
    expect(
      classifyHostedPrecreateFailure({ status: 403, code: 'organization_access_denied' })
    ).toEqual({ code: '403:organization_access_denied', authRefused: false });
    // The hosted row belongs to a different creator, which is also a row-level denial.
    expect(classifyHostedPrecreateFailure({ status: 403, code: 'creator_mismatch' })).toEqual({
      code: '403:creator_mismatch',
      authRefused: false,
    });
    expect(classifyHostedPrecreateFailure({ status: null, code: 'transport_error' })).toEqual({
      code: 'transport_error',
      authRefused: false,
    });
    expect(classifyHostedPrecreateFailure({ status: 503, code: 'tenant_unavailable' })).toEqual({
      code: '503:tenant_unavailable',
      authRefused: false,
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
  it('never adopts a root deleted before the Session Sync call', async () => {
    const calls: string[] = [];
    const result = await reconcileHostedRoot({
      ...root,
      readLiveness: async () => 'deleted',
      precreate: async () => {
        calls.push('precreate');
        return { ok: true, created: true, adopted: false };
      },
    });
    expect(result).toEqual({ outcome: 'skipped_deleted' });
    expect(calls).toEqual([]);
  });

  it('counts a deletion that landed after the precreate as skipped', async () => {
    let live: 'live' | 'deleted' = 'live';
    const result = await reconcileHostedRoot({
      ...root,
      readLiveness: async () => live,
      precreate: async () => {
        live = 'deleted';
        return { ok: true, created: false, adopted: true };
      },
    });
    // The authorized deletion tombstones the adopted row; the server-side fence closes the
    // reverse order, so the backfill needs no compensating delete.
    expect(result).toEqual({ outcome: 'skipped_deleted' });
  });

  it('fails an uncertain precreate even when the root disappeared meanwhile', async () => {
    let live: 'live' | 'deleted' = 'live';
    await expect(
      reconcileHostedRoot({
        ...root,
        readLiveness: async () => live,
        precreate: async () => {
          live = 'deleted';
          return { ok: false, code: 'transport_error' };
        },
      })
    ).resolves.toEqual({ outcome: 'failed', failureCode: 'transport_error' });
  });

  it('skips session_deleted only when PostgreSQL confirms the binding is gone', async () => {
    let live: 'live' | 'deleted' = 'live';
    await expect(
      reconcileHostedRoot({
        ...root,
        readLiveness: async () => live,
        precreate: async () => {
          live = 'deleted';
          return { ok: false, code: '410:session_deleted' };
        },
      })
    ).resolves.toEqual({ outcome: 'skipped_deleted' });

    // A tombstone on a live root is a mismatch the operator must see.
    await expect(
      reconcileHostedRoot({
        ...root,
        readLiveness: async () => 'live',
        precreate: async () => ({ ok: false, code: '410:session_deleted' }),
      })
    ).resolves.toEqual({ outcome: 'failed', failureCode: '410:session_deleted' });
  });

  it('keeps a live refusal as a failure', async () => {
    await expect(
      reconcileHostedRoot({
        ...root,
        readLiveness: async () => 'live',
        precreate: async () => ({ ok: false, code: '409:source_conflict' }),
      })
    ).resolves.toEqual({ outcome: 'failed', failureCode: '409:source_conflict' });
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

  it.each(['organization_access_denied', 'creator_mismatch'])(
    'counts a %s row as failed and continues past it',
    async denial => {
      const denied = rows[1]!;
      const seen: string[] = [];
      const run = await runHostedReconciliation({
        batchSize: 2,
        readPage: page(rows),
        reconcile: async row => {
          seen.push(row.sessionId);
          if (row.sessionId !== denied.sessionId) return { outcome: 'created' };
          const failure = classifyHostedPrecreateFailure({ status: 403, code: denial });
          return {
            outcome: 'failed',
            failureCode: failure.code,
            authRefused: failure.authRefused,
          };
        },
      });
      // No credential can admit this row, so the scan reaches the end instead of stopping on it.
      expect(run.stop).toBe('complete');
      expect(seen).toEqual(rows.map(row => row.sessionId));
      expect(run.summary.scanned).toBe(3);
      expect(run.summary.created).toBe(2);
      expect(run.summary.failed).toBe(1);
      expect(run.summary.failures).toEqual({ [`403:${denial}`]: 1 });
      // The cursor advances past the denied row; the nonzero exit comes from its failed count.
      expect(run.nextCursor).toEqual({
        sessionId: rows[2]!.sessionId,
        kiloUserId: root.kiloUserId,
      });
    }
  );

  it('stops a credential refusal before the refused row and keeps the cursor', async () => {
    for (const refusal of [
      { status: 401, code: 'invalid_token' },
      { status: 403, code: 'http_error' },
    ]) {
      const refused = rows[1]!;
      const seen: string[] = [];
      const run = await runHostedReconciliation({
        batchSize: 2,
        readPage: page(rows),
        reconcile: async row => {
          seen.push(row.sessionId);
          if (row.sessionId !== refused.sessionId) return { outcome: 'created' };
          const failure = classifyHostedPrecreateFailure(refusal);
          return { outcome: 'failed', failureCode: failure.code, authRefused: failure.authRefused };
        },
      });
      expect(run.stop).toBe('auth_refused');
      expect(seen).toEqual([rows[0]!.sessionId, refused.sessionId]);
      expect(run.summary.scanned).toBe(1);
      expect(run.summary.created).toBe(1);
      expect(run.summary.failed).toBe(0);
      expect(run.nextCursor).toEqual({
        sessionId: rows[0]!.sessionId,
        kiloUserId: root.kiloUserId,
      });
    }
  });
});

type FakeQueryBuilder = {
  from(table: unknown): FakeQueryBuilder;
  where(...args: unknown[]): FakeQueryBuilder;
  limit(...args: unknown[]): FakeQueryBuilder;
  orderBy(...args: unknown[]): FakeQueryBuilder;
  for(mode: string): FakeQueryBuilder;
  then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown): void;
};

type FakeDb = {
  select(selection?: unknown): FakeQueryBuilder;
  update(table: unknown): {
    set(values: unknown): { where(condition?: unknown): Promise<void> };
  };
  transaction<T>(callback: (tx: FakeDb) => Promise<T>): Promise<T>;
};

type StoredWorktreeRow = {
  session_manifest: unknown;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
};

type FakeMemberRow = {
  sessionId: string;
  cloudAgentSessionId: string | null;
  createdAt: string;
};

function createFakeBackfillDb(input: { row: StoredWorktreeRow | null; members?: FakeMemberRow[] }) {
  const events: string[] = [];
  const updates: unknown[] = [];
  const db: FakeDb = {
    select() {
      let table: unknown;
      let lock = false;
      const builder: FakeQueryBuilder = {
        from(next) {
          table = next;
          return builder;
        },
        where() {
          return builder;
        },
        limit() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        for(mode) {
          if (table !== cloud_agent_worktrees || mode !== 'update') {
            throw new Error('unexpected lock');
          }
          lock = true;
          events.push('lock');
          return builder;
        },
        then(resolve, reject) {
          Promise.resolve()
            .then(() => {
              if (table === cloud_agent_worktrees) {
                events.push(lock ? 'locked-worktree-read' : 'worktree-read');
                return input.row ? [input.row] : [];
              }
              if (table === cli_sessions_v2) {
                events.push('members-read');
                return input.members ?? [];
              }
              throw new Error('unexpected select table');
            })
            .then(resolve, reject);
        },
      };
      return builder;
    },
    update(table) {
      if (table !== cloud_agent_worktrees) throw new Error('unexpected update table');
      return {
        set(values) {
          return {
            where() {
              events.push('update');
              updates.push(values);
              return Promise.resolve();
            },
          };
        },
      };
    },
    transaction(callback) {
      events.push('transaction');
      return callback(db);
    },
  };
  return {
    db: db as unknown as Parameters<typeof backfillWorktreeSessionManifest>[0],
    events,
    updates,
  };
}

const worktreeId = 'wt_11111111-1111-4111-8111-111111111111';
const memberRow = (entry: WorktreeSessionManifestEntry): FakeMemberRow => ({
  sessionId: entry.sessionId,
  cloudAgentSessionId: entry.cloudAgentSessionId,
  createdAt: entry.createdAt,
});
const activeRow = (sessionManifest: unknown): StoredWorktreeRow => ({
  session_manifest: sessionManifest,
  deletion_started_at: null,
  deletion_completed_at: null,
});

describe('backfillWorktreeSessionManifest', () => {
  it('dry-run reads and plans without locking, opening a transaction, or writing', async () => {
    const fake = createFakeBackfillDb({ row: activeRow([]), members: [memberRow(first)] });
    await expect(
      backfillWorktreeSessionManifest(fake.db, { worktreeId, dryRun: true })
    ).resolves.toEqual({ status: 'updated', entriesAdded: 1 });
    expect(fake.events).toEqual(['worktree-read', 'members-read']);
    expect(fake.updates).toEqual([]);
  });

  it('write mode locks the row before reading members and persists changes', async () => {
    const fake = createFakeBackfillDb({ row: activeRow([]), members: [memberRow(first)] });
    await expect(
      backfillWorktreeSessionManifest(fake.db, { worktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'updated', entriesAdded: 1 });
    expect(fake.events).toEqual([
      'transaction',
      'lock',
      'locked-worktree-read',
      'members-read',
      'update',
    ]);
    expect(fake.updates).toEqual([{ session_manifest: [first] }]);
  });

  it.each([true, false])(
    'reports the same terminal results without writing in %s mode',
    async dryRun => {
      const scenarios: {
        input: { row: StoredWorktreeRow | null; members?: FakeMemberRow[] };
        expected: Awaited<ReturnType<typeof backfillWorktreeSessionManifest>>;
      }[] = [
        { input: { row: null }, expected: { status: 'skipped', reason: 'missing' } },
        {
          input: {
            row: { ...activeRow([]), deletion_started_at: '2026-01-02T00:00:00.000Z' },
          },
          expected: { status: 'skipped', reason: 'deleting' },
        },
        {
          input: {
            row: { ...activeRow([]), deletion_completed_at: '2026-01-02T00:00:00.000Z' },
          },
          expected: { status: 'skipped', reason: 'deleting' },
        },
        {
          input: { row: activeRow([{ sessionId: first.sessionId }]) },
          expected: { status: 'invalid' },
        },
        {
          input: {
            row: activeRow([]),
            members: [{ ...memberRow(first), cloudAgentSessionId: '' }],
          },
          expected: { status: 'invalid' },
        },
        {
          input: { row: activeRow([first]), members: [memberRow(first)] },
          expected: { status: 'unchanged' },
        },
      ];
      for (const scenario of scenarios) {
        const fake = createFakeBackfillDb(scenario.input);
        await expect(
          backfillWorktreeSessionManifest(fake.db, { worktreeId, dryRun })
        ).resolves.toEqual(scenario.expected);
        expect(fake.updates).toEqual([]);
        if (dryRun) {
          expect(fake.events).not.toContain('transaction');
          expect(fake.events).not.toContain('lock');
        } else {
          expect(fake.events.slice(0, 2)).toEqual(['transaction', 'lock']);
        }
      }
    }
  );

  it.each([true, false])(
    'reports a same-length Cloud Agent id correction as updated with zero added in %s mode',
    async dryRun => {
      const stale = {
        ...first,
        cloudAgentSessionId: 'workspace_99999999-9999-4999-8999-999999999999',
      } as WorktreeSessionManifestEntry;
      const fake = createFakeBackfillDb({
        row: activeRow([stale]),
        members: [memberRow(first)],
      });
      await expect(
        backfillWorktreeSessionManifest(fake.db, { worktreeId, dryRun })
      ).resolves.toEqual({ status: 'updated', entriesAdded: 0 });
      expect(fake.updates).toEqual(dryRun ? [] : [{ session_manifest: [first] }]);
    }
  );
});
