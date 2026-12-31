import { QueryClient, QueryObserver } from '@tanstack/react-query';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  getWorktreeChangesOutputSchema,
  type GetWorktreeChangesOutput,
  type WorktreeChangesSnapshot,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  buildWorktreeChangesTree,
  canOpenWorktreeChanges,
  createWorktreeChangesRefresher,
  deserializeWorktreeChangesViewMode,
  formatWorktreeChangesBaseBranch,
  getWorktreeChangesFileKey,
  getWorktreeChangesQueryKey,
  getWorktreeChangesTotals,
  getWorktreeFileQueryKey,
  groupWorktreeChangesByDirectory,
  groupWorktreeChangesByScope,
  groupWorktreeChangesByRepository,
  matchesWorktreeChangesQueryKey,
  preserveNewerWorktreeChanges,
  resolveWorktreeChangesSelection,
  shouldRefreshWorktreeChangesOnOpen,
  validateWorktreeChangesOutput,
  WORKTREE_CHANGES_OPENING_REFRESH_MAX_AGE_MS,
  worktreeChangesMessages,
  type WorktreeChangesFile,
  type WorktreeChangesTreeNode,
} from './worktree-changes';

const snapshot: WorktreeChangesSnapshot = {
  schemaVersion: 2,
  revision: 3,
  capturedAt: '2026-08-26T12:00:00.000Z',
  comparison: { baseRef: 'origin/main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  files: [
    {
      path: 'src/odd\nfile\tname.ts',
      revision: 3,
      status: 'modified',
      additions: 2,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
    },
  ],
  truncated: false,
};

function messages(overrides: Partial<Parameters<typeof worktreeChangesMessages>[0]> = {}) {
  return worktreeChangesMessages({
    snapshot,
    savedReadPending: false,
    savedReadFailed: false,
    refreshPending: false,
    refreshFailed: false,
    refreshStatus: undefined,
    ...overrides,
  });
}

describe('getWorktreeChangesTotals', () => {
  it('counts a file in both comparisons once', () => {
    expect(
      getWorktreeChangesTotals({
        ...snapshot,
        files: [
          { ...snapshot.files[0], scope: 'uncommitted' },
          { ...snapshot.files[0], scope: 'against-base-branch' },
        ],
      })
    ).toEqual({ fileCount: 1, additions: 4, deletions: 2, countsComplete: true });
  });
  it.each([null, undefined])('returns null for an unavailable snapshot: %p', missing => {
    expect(getWorktreeChangesTotals(missing)).toBeNull();
  });

  it('returns complete zero totals for a saved empty snapshot', () => {
    expect(getWorktreeChangesTotals({ ...snapshot, files: [] })).toEqual({
      fileCount: 0,
      additions: 0,
      deletions: 0,
      countsComplete: true,
    });
  });

  it('sums text changes across statuses and tracking states without mutating the snapshot', () => {
    const mixedSnapshot: WorktreeChangesSnapshot = {
      ...snapshot,
      files: [
        { ...snapshot.files[0] },
        {
          ...snapshot.files[0],
          path: 'src/added.ts',
          status: 'added',
          additions: 5,
          deletions: 0,
        },
        {
          ...snapshot.files[0],
          path: 'src/deleted.ts',
          status: 'deleted',
          additions: 0,
          deletions: 7,
        },
        {
          ...snapshot.files[0],
          path: 'untracked.txt',
          status: 'added',
          additions: 3,
          deletions: 0,
          tracked: false,
        },
        {
          ...snapshot.files[0],
          path: 'image.png',
          additions: 100,
          deletions: 200,
          binary: true,
          countsComplete: false,
        },
      ],
    };
    const original = structuredClone(mixedSnapshot);

    expect(getWorktreeChangesTotals(mixedSnapshot)).toEqual({
      fileCount: 5,
      additions: 10,
      deletions: 8,
      countsComplete: true,
    });
    expect(mixedSnapshot).toEqual(original);
  });

  it.each([true, false])(
    'ignores binary counters and completeness when binary countsComplete is %s',
    countsComplete => {
      expect(
        getWorktreeChangesTotals({
          ...snapshot,
          files: [
            {
              ...snapshot.files[0],
              path: 'untracked.bin',
              status: 'added',
              tracked: false,
              binary: true,
              additions: 100,
              deletions: 200,
              countsComplete,
            },
          ],
        })
      ).toEqual({ fileCount: 1, additions: 0, deletions: 0, countsComplete: true });
    }
  );

  it('preserves known subtotals when the snapshot is truncated', () => {
    expect(getWorktreeChangesTotals({ ...snapshot, truncated: true })).toEqual({
      fileCount: 1,
      additions: 2,
      deletions: 1,
      countsComplete: false,
    });
  });

  it('does not report omitted entries as complete zero totals', () => {
    expect(getWorktreeChangesTotals({ ...snapshot, files: [], truncated: true })).toEqual({
      fileCount: 0,
      additions: 0,
      deletions: 0,
      countsComplete: false,
    });
  });

  it('includes known counts from partial text files alongside complete files', () => {
    expect(
      getWorktreeChangesTotals({
        ...snapshot,
        files: [
          { ...snapshot.files[0], countsComplete: false },
          {
            ...snapshot.files[0],
            path: 'untracked.txt',
            status: 'added',
            additions: 7,
            deletions: 0,
            tracked: false,
          },
        ],
      })
    ).toEqual({ fileCount: 2, additions: 9, deletions: 1, countsComplete: false });
  });

  it('does not report unknown text counts as complete zero totals', () => {
    expect(
      getWorktreeChangesTotals({
        ...snapshot,
        files: [{ ...snapshot.files[0], additions: 0, deletions: 0, countsComplete: false }],
      })
    ).toEqual({ fileCount: 1, additions: 0, deletions: 0, countsComplete: false });
  });
});

describe('scoped changes sections', () => {
  const uncommitted: WorktreeChangesFile = { ...snapshot.files[0], scope: 'uncommitted' };
  const committed: WorktreeChangesFile = { ...snapshot.files[0], scope: 'against-base-branch' };

  it('orders uncommitted before against base branch and retains the same path in both', () => {
    expect(groupWorktreeChangesByScope([committed, uncommitted])).toEqual([
      { label: 'Uncommitted', scope: 'uncommitted', files: [uncommitted] },
      { label: 'Against base branch', scope: 'against-base-branch', files: [committed] },
    ]);
  });

  it('shows both sections even when one is empty', () => {
    expect(groupWorktreeChangesByScope([committed])[0].files).toEqual([]);
    expect(groupWorktreeChangesByScope([])).toHaveLength(2);
  });

  it('does not mislabel legacy combined captures as either comparison', () => {
    expect(groupWorktreeChangesByScope(snapshot.files)[2]).toEqual({
      label: 'Saved changes',
      scope: undefined,
      files: snapshot.files,
    });
  });

  it('preserves selection by comparison and prefers uncommitted on removal', () => {
    const committedKey = getWorktreeChangesFileKey(committed);
    expect(resolveWorktreeChangesSelection(committedKey, [committed, uncommitted])).toBe(
      committedKey
    );
    expect(resolveWorktreeChangesSelection(committedKey, [uncommitted])).toBe(
      getWorktreeChangesFileKey(uncommitted)
    );
    expect(resolveWorktreeChangesSelection(null, [committed, uncommitted])).toBe(
      getWorktreeChangesFileKey(uncommitted)
    );
  });
});

describe('worktree changes capability', () => {
  it('uses the control ID rather than a Kilo or legacy session ID', () => {
    expect(canOpenWorktreeChanges('workspace_12345678-1234-4234-9234-123456789abc', false)).toBe(
      true
    );
    expect(canOpenWorktreeChanges('agent_12345678-1234-4234-9234-123456789abc', false)).toBe(false);
    expect(canOpenWorktreeChanges('ses_12345678901234567890123456', false)).toBe(false);
    expect(canOpenWorktreeChanges(null, false)).toBe(false);
    expect(canOpenWorktreeChanges(undefined, false)).toBe(false);
  });

  it('excludes read-only views independently of the session prefix', () => {
    expect(canOpenWorktreeChanges('workspace_12345678-1234-4234-9234-123456789abc', true)).toBe(
      false
    );
  });
});

describe('matchesWorktreeChangesQueryKey', () => {
  it('matches only canonical worktree snapshot keys for the requested worktree', () => {
    const scope = {
      userId: 'user-alice',
      organizationId: 'org-1',
      cloudAgentSessionId: 'workspace-chat-a',
      worktreeId: 'worktree-a',
    };
    const key = getWorktreeChangesQueryKey(scope);
    expect(
      getWorktreeChangesQueryKey({ ...scope, cloudAgentSessionId: 'workspace-chat-b' })
    ).toEqual(key);
    expect(matchesWorktreeChangesQueryKey(key, { worktreeId: 'worktree-a' })).toBe(true);
    expect(matchesWorktreeChangesQueryKey(key, { worktreeId: 'worktree-b' })).toBe(false);
    expect(
      matchesWorktreeChangesQueryKey(
        getWorktreeFileQueryKey({ ...scope, path: 'src/a.ts', expectedRevision: 3 }),
        { worktreeId: 'worktree-a' }
      )
    ).toBe(false);
    expect(
      matchesWorktreeChangesQueryKey(
        getWorktreeChangesQueryKey({
          userId: scope.userId,
          organizationId: scope.organizationId,
          cloudAgentSessionId: 'workspace-chat-a',
        }),
        { worktreeId: 'worktree-a' }
      )
    ).toBe(false);
    expect(
      matchesWorktreeChangesQueryKey(['other', 'user-alice', null, ['worktree', 'worktree-a']], {
        worktreeId: 'worktree-a',
      })
    ).toBe(false);
  });
});

describe('saved worktree changes cache', () => {
  let queryClient: QueryClient;
  const scope = {
    userId: 'user-alice',
    cloudAgentSessionId: 'workspace-chat-a',
    worktreeId: 'worktree-a',
  };
  const queryKey = getWorktreeChangesQueryKey(scope);

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { structuralSharing: preserveNewerWorktreeChanges, retry: false },
      },
    });
  });

  afterEach(() => queryClient.clear());

  it('accepts newer revisions, preserves unusual paths, and ignores clock ordering', () => {
    const newer = { ...snapshot, revision: 4, capturedAt: '2026-08-26T11:00:00.000Z' };
    expect(preserveNewerWorktreeChanges({ snapshot }, { snapshot: newer })).toEqual({
      snapshot: newer,
    });
  });

  it.each([
    null,
    { ...snapshot, revision: 2 },
    { ...snapshot, capturedAt: '2026-08-26T13:00:00.000Z' },
  ])('does not replace newer or equal saved revisions', incoming => {
    expect(preserveNewerWorktreeChanges({ snapshot }, { snapshot: incoming })).toEqual({
      snapshot,
    });
  });

  it('returns the validated previous snapshot by reference without re-parsing it', () => {
    const parse = jest.spyOn(getWorktreeChangesOutputSchema, 'parse');
    const safeParse = jest.spyOn(getWorktreeChangesOutputSchema, 'safeParse');
    try {
      const previous = { snapshot };
      expect(preserveNewerWorktreeChanges(previous, { snapshot })).toBe(previous);
      expect(preserveNewerWorktreeChanges(previous, { snapshot: null })).toBe(previous);
      expect(parse).not.toHaveBeenCalled();
      expect(safeParse.mock.calls.filter(([value]) => value === previous)).toHaveLength(1);
    } finally {
      parse.mockRestore();
      safeParse.mockRestore();
    }
  });

  it('validates each payload once and reuses normalized legacy outputs by reference', () => {
    const parse = jest.spyOn(getWorktreeChangesOutputSchema, 'parse');
    const safeParse = jest.spyOn(getWorktreeChangesOutputSchema, 'safeParse');
    try {
      const legacy = {
        schemaVersion: 1,
        capturedAt: snapshot.capturedAt,
        revision: snapshot.revision,
        comparison: snapshot.comparison,
        files: snapshot.files.map(({ revision: _revision, ...file }) => file),
        truncated: snapshot.truncated,
      };
      const rawLegacy = { snapshot: legacy };
      const normalized = preserveNewerWorktreeChanges(undefined, rawLegacy);
      expect(normalized.snapshot?.schemaVersion).toBe(WORKTREE_CHANGES_SCHEMA_VERSION);
      expect(safeParse.mock.calls.filter(([value]) => value === rawLegacy)).toHaveLength(1);
      expect(parse.mock.calls.filter(([value]) => value === rawLegacy)).toHaveLength(0);

      const nullIncoming = validateWorktreeChangesOutput({ snapshot: null });
      const callsBeforeReuse = {
        parse: parse.mock.calls.length,
        safeParse: safeParse.mock.calls.length,
      };
      expect(validateWorktreeChangesOutput(normalized)).toBe(normalized);
      expect(preserveNewerWorktreeChanges(normalized, nullIncoming)).toBe(normalized);
      expect(parse.mock.calls.length).toBe(callsBeforeReuse.parse);
      expect(safeParse.mock.calls.length).toBe(callsBeforeReuse.safeParse);

      const newer = validateWorktreeChangesOutput({
        snapshot: { ...snapshot, revision: snapshot.revision + 1 },
      });
      const callsBeforeComparison = {
        parse: parse.mock.calls.length,
        safeParse: safeParse.mock.calls.length,
      };
      expect(preserveNewerWorktreeChanges(normalized, newer)).toBe(newer);
      expect(preserveNewerWorktreeChanges(newer, normalized)).toBe(newer);
      expect(parse.mock.calls.length).toBe(callsBeforeComparison.parse);
      expect(safeParse.mock.calls.length).toBe(callsBeforeComparison.safeParse);
    } finally {
      parse.mockRestore();
      safeParse.mockRestore();
    }
  });

  it('still rejects malformed incoming payloads', () => {
    const malformed = { snapshot: { ...snapshot, files: [{ path: 'src/a.ts' }] } };
    expect(() => preserveNewerWorktreeChanges(undefined, malformed)).toThrow();
    expect(() => validateWorktreeChangesOutput(malformed)).toThrow();
  });

  it('normalizes and preserves a newer legacy previous snapshot', () => {
    const legacy = {
      schemaVersion: 1,
      capturedAt: snapshot.capturedAt,
      revision: snapshot.revision,
      comparison: snapshot.comparison,
      files: snapshot.files.map(({ revision: _revision, ...file }) => file),
      truncated: snapshot.truncated,
    };
    const preserved = preserveNewerWorktreeChanges(
      { snapshot: legacy },
      { snapshot: { ...snapshot, revision: snapshot.revision - 1 } }
    ).snapshot;
    expect(preserved).toEqual(snapshot);
    expect(preserved?.schemaVersion).toBe(WORKTREE_CHANGES_SCHEMA_VERSION);
  });

  it.each([
    { snapshot: { ...snapshot, comparison: undefined } },
    { snapshot: { ...snapshot, files: [{ path: 'src/a.ts' }] } },
    { snapshot: { ...snapshot, capturedAt: 'not-a-date' } },
  ])('falls back to incoming when the cached previous snapshot is malformed', previous => {
    expect(preserveNewerWorktreeChanges(previous, { snapshot: null })).toEqual({ snapshot: null });
  });

  it('keeps the repositories of a multi-repository snapshot', () => {
    const repositories = [
      { path: 'web', repoFullName: 'acme/web', comparison: snapshot.comparison, truncated: false },
    ];
    const grouped = { ...snapshot, repositories };
    expect(preserveNewerWorktreeChanges(undefined, { snapshot: grouped })).toEqual({
      snapshot: grouped,
    });
  });

  it('can initialize saved data from an offline or failed refresh response', () => {
    expect(preserveNewerWorktreeChanges(undefined, { snapshot })).toEqual({ snapshot });
    expect(preserveNewerWorktreeChanges({ snapshot: null }, { snapshot })).toEqual({ snapshot });
    expect(preserveNewerWorktreeChanges(undefined, { snapshot: null })).toEqual({ snapshot: null });
  });

  it('does not let an in-flight saved read overwrite a newer refresh', async () => {
    queryClient.setQueryData(queryKey, { snapshot });
    const read = Promise.withResolvers<GetWorktreeChangesOutput>();
    const pendingRead = queryClient.query({ queryKey, queryFn: () => read.promise });
    const newer = { ...snapshot, revision: 4 };
    queryClient.setQueryData(queryKey, { snapshot: newer });
    read.resolve({ snapshot });
    await pendingRead;

    expect(queryClient.getQueryData(queryKey)).toEqual({ snapshot: newer });
  });

  it('shares newer revisions across sibling chats without accepting delayed older reads', async () => {
    const siblingKey = getWorktreeChangesQueryKey({
      ...scope,
      cloudAgentSessionId: 'workspace-chat-b',
    });
    queryClient.setQueryData(queryKey, { snapshot });
    expect(queryClient.getQueryData(siblingKey)).toEqual({ snapshot });
    const read = Promise.withResolvers<GetWorktreeChangesOutput>();
    const pendingRead = queryClient.query({ queryKey, queryFn: () => read.promise });
    const newer = { ...snapshot, revision: 4 };
    queryClient.setQueryData(siblingKey, { snapshot: newer });
    read.resolve({ snapshot });
    await pendingRead;
    expect(queryClient.getQueryData(queryKey)).toEqual({ snapshot: newer });
    expect(queryClient.getQueryData(siblingKey)).toEqual({ snapshot: newer });
  });

  it('keeps different worktrees isolated without a global revision floor', () => {
    const nextSessionKey = getWorktreeChangesQueryKey({ ...scope, worktreeId: 'worktree-b' });
    queryClient.setQueryData(queryKey, { snapshot });
    expect(queryClient.getQueryData(nextSessionKey)).toBeUndefined();
    queryClient.setQueryData(nextSessionKey, { snapshot: { ...snapshot, revision: 1 } });
    queryClient.setQueryData(queryKey, { snapshot: { ...snapshot, revision: 4 } });

    expect(queryClient.getQueryData(nextSessionKey)).toEqual({
      snapshot: { ...snapshot, revision: 1 },
    });
  });

  it.each(['organization-a', 'organization-b', 'personal'])(
    'does not share personal data with organization %s',
    organizationId => {
      queryClient.setQueryData(queryKey, { snapshot });
      expect(
        queryClient.getQueryData(getWorktreeChangesQueryKey({ ...scope, organizationId }))
      ).toBeUndefined();
    }
  );

  it('does not share data between organizations', () => {
    queryClient.setQueryData(
      getWorktreeChangesQueryKey({ ...scope, organizationId: 'organization-a' }),
      { snapshot }
    );
    expect(
      queryClient.getQueryData(
        getWorktreeChangesQueryKey({ ...scope, organizationId: 'organization-b' })
      )
    ).toBeUndefined();
  });

  it('falls back to isolated sessions without colliding with a worktree of the same name', () => {
    const sessionKey = getWorktreeChangesQueryKey({
      userId: scope.userId,
      cloudAgentSessionId: 'worktree-a',
    });
    queryClient.setQueryData(queryKey, { snapshot });
    expect(queryClient.getQueryData(sessionKey)).toBeUndefined();
    queryClient.setQueryData(sessionKey, { snapshot });
    expect(
      queryClient.getQueryData(
        getWorktreeChangesQueryKey({
          userId: scope.userId,
          cloudAgentSessionId: 'workspace-chat-b',
        })
      )
    ).toBeUndefined();
  });

  it('serves nothing to another user for the same session, worktree and organization', () => {
    queryClient.setQueryData(queryKey, { snapshot });
    const aliceFileKey = getWorktreeFileQueryKey({
      ...scope,
      path: 'src/file.ts',
      expectedRevision: snapshot.revision,
    });
    queryClient.setQueryDefaults(aliceFileKey, { structuralSharing: true });
    queryClient.setQueryData(aliceFileKey, { revision: snapshot.revision, text: 'saved file' });
    for (const other of [
      { ...scope, userId: 'user-bob' },
      { ...scope, userId: 'user-bob', organizationId: 'organization-a' },
    ]) {
      expect(queryClient.getQueryData(getWorktreeChangesQueryKey(other))).toBeUndefined();
    }
    expect(queryClient.getQueryData(aliceFileKey)).toEqual({
      revision: snapshot.revision,
      text: 'saved file',
    });
    expect(
      queryClient.getQueryData(
        getWorktreeFileQueryKey({
          ...scope,
          userId: 'user-bob',
          path: 'src/file.ts',
          expectedRevision: snapshot.revision,
        })
      )
    ).toBeUndefined();
  });

  it('shares file records across siblings only for the same organization, worktree, path, and revision', () => {
    const fileScope = { ...scope, path: 'src/file.ts', expectedRevision: 3 };
    const fileKey = getWorktreeFileQueryKey(fileScope);
    const record = { revision: 3, text: 'saved file' };
    queryClient.setQueryDefaults(fileKey, { structuralSharing: true });
    queryClient.setQueryData(fileKey, record);
    expect(
      queryClient.getQueryData(
        getWorktreeFileQueryKey({ ...fileScope, cloudAgentSessionId: 'workspace-chat-b' })
      )
    ).toEqual(record);
    for (const overrides of [
      { worktreeId: 'worktree-b' },
      { organizationId: 'organization-a' },
      { userId: 'user-bob' },
      { path: 'src/other.ts' },
      { expectedRevision: 4 },
      { worktreeId: undefined },
    ]) {
      expect(
        queryClient.getQueryData(getWorktreeFileQueryKey({ ...fileScope, ...overrides }))
      ).toBeUndefined();
    }
  });
});

describe('worktree changes refresh coordination', () => {
  const queryKey = ['worktree-changes', 'user-alice', null, ['session', 'workspace-a']] as const;
  const saved = (revision: number): GetWorktreeChangesOutput => ({
    snapshot: { ...snapshot, revision },
  });
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { structuralSharing: preserveNewerWorktreeChanges, retry: false },
      },
    });
  });

  afterEach(() => queryClient.clear());

  it.each([false, true])(
    'supersedes an initial read once (connection refresh: %s)',
    async connectionRefresh => {
      const initial = Promise.withResolvers<GetWorktreeChangesOutput>();
      const initialStarted = Promise.withResolvers<void>();
      const next = Promise.withResolvers<GetWorktreeChangesOutput>();
      const nextStarted = Promise.withResolvers<void>();
      const signals: AbortSignal[] = [];
      const observer = new QueryObserver(queryClient, {
        queryKey,
        staleTime: Infinity,
        initialData: connectionRefresh ? { snapshot: null } : undefined,
        queryFn: ({ signal }) => {
          signals.push(signal);
          if (signals.length === 1) {
            initialStarted.resolve();
            return initial.promise;
          }
          nextStarted.resolve();
          return next.promise;
        },
      });
      const unsubscribe = observer.subscribe(() => {});
      const refresher = createWorktreeChangesRefresher(queryClient, queryKey);
      try {
        if (connectionRefresh) void refresher.request({ revision: 0, force: true });
        await initialStarted.promise;
        const refreshing = refresher.request({ revision: 4, force: false });
        await nextStarted.promise;
        expect(signals[0].aborted).toBe(true);
        expect(signals[1].aborted).toBe(false);
        next.resolve(saved(4));
        await refreshing;
        initial.resolve(saved(3));
        await initial.promise;
        expect(queryClient.getQueryData(queryKey)).toEqual(saved(4));
        expect(signals).toHaveLength(2);
      } finally {
        initial.resolve(saved(3));
        next.resolve(saved(4));
        refresher.dispose();
        unsubscribe();
      }
    }
  );

  it.each([
    { returnedRevision: 4, reconnected: false, expectedReads: 2 },
    { returnedRevision: 7, reconnected: false, expectedReads: 1 },
    { returnedRevision: 7, reconnected: true, expectedReads: 2 },
  ])(
    'coalesces a burst with reply $returnedRevision and reconnect $reconnected into $expectedReads reads',
    async ({ returnedRevision, reconnected, expectedReads }) => {
      queryClient.setQueryData(queryKey, saved(3));
      const first = Promise.withResolvers<GetWorktreeChangesOutput>();
      const firstStarted = Promise.withResolvers<void>();
      const signals: AbortSignal[] = [];
      const observer = new QueryObserver(queryClient, {
        queryKey,
        staleTime: Infinity,
        queryFn: ({ signal }) => {
          signals.push(signal);
          if (signals.length === 1) {
            firstStarted.resolve();
            return first.promise;
          }
          return Promise.resolve(saved(7));
        },
      });
      const unsubscribe = observer.subscribe(() => {});
      const refresher = createWorktreeChangesRefresher(queryClient, queryKey);
      try {
        const refreshing = refresher.request({ revision: 4, force: false });
        await firstStarted.promise;
        for (const revision of [5, 7, 6]) {
          expect(refresher.request({ revision, force: false })).toBe(refreshing);
        }
        if (reconnected) {
          expect(refresher.request({ revision: 6, force: true })).toBe(refreshing);
        }
        expect(signals).toHaveLength(1);
        expect(signals[0].aborted).toBe(false);
        first.resolve(saved(returnedRevision));
        await refreshing;
        expect(signals).toHaveLength(expectedReads);
        expect(signals.every(signal => !signal.aborted)).toBe(true);
        expect(queryClient.getQueryData(queryKey)).toEqual(saved(7));
      } finally {
        first.resolve(saved(7));
        refresher.dispose();
        unsubscribe();
      }
    }
  );

  it('discards queued reads on disposal without touching another session cache', async () => {
    queryClient.setQueryData(queryKey, saved(3));
    const otherKey = getWorktreeChangesQueryKey({
      userId: 'user-alice',
      cloudAgentSessionId: 'workspace-b',
      organizationId: 'organization-b',
    });
    queryClient.setQueryData(otherKey, saved(1));
    const first = Promise.withResolvers<GetWorktreeChangesOutput>();
    const started = Promise.withResolvers<void>();
    const queryFn = jest.fn(() => {
      started.resolve();
      return first.promise;
    });
    const observer = new QueryObserver(queryClient, { queryKey, staleTime: Infinity, queryFn });
    const unsubscribe = observer.subscribe(() => {});
    const refresher = createWorktreeChangesRefresher(queryClient, queryKey);
    try {
      const refreshing = refresher.request({ revision: 4, force: false });
      await started.promise;
      void refresher.request({ revision: 5, force: true });
      refresher.dispose();
      first.resolve(saved(4));
      await refreshing;
      await refresher.request({ revision: 6, force: true });
      expect(queryFn).toHaveBeenCalledTimes(1);
      expect(queryClient.getQueryData(otherKey)).toEqual(saved(1));
    } finally {
      first.resolve(saved(4));
      refresher.dispose();
      unsubscribe();
    }
  });

  it('lets a read retry recover without another ready notification', async () => {
    queryClient.setQueryData(queryKey, saved(3));
    const queryFn = jest
      .fn<Promise<GetWorktreeChangesOutput>, []>()
      .mockRejectedValueOnce(new Error('Transient read failure'))
      .mockResolvedValue(saved(4));
    const observer = new QueryObserver(queryClient, {
      queryKey,
      staleTime: Infinity,
      retry: 2,
      retryDelay: 0,
      queryFn,
    });
    const unsubscribe = observer.subscribe(() => {});
    const refresher = createWorktreeChangesRefresher(queryClient, queryKey);
    try {
      await refresher.request({ revision: 4, force: false });
      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(queryKey)).toEqual(saved(4));
    } finally {
      refresher.dispose();
      unsubscribe();
    }
  });
});

describe('worktree changes messages', () => {
  it('keeps saved content while refresh is pending', () => {
    expect(messages({ refreshPending: true })).toEqual({
      notice: 'Refreshing…',
      empty: null,
    });
  });

  it('labels offline saved data without treating it as empty', () => {
    expect(messages({ refreshStatus: 'offline' })).toEqual({
      notice: 'Offline · showing saved changes.',
      empty: null,
    });
  });

  it.each([{ refreshStatus: 'failed' as const }, { refreshFailed: true }])(
    'preserves saved content when refresh fails',
    failure => {
      expect(messages(failure)).toEqual({
        notice: 'Refresh failed · showing saved changes.',
        empty: null,
      });
    }
  );

  it('preserves saved content when the saved read fails', () => {
    expect(messages({ savedReadFailed: true })).toEqual({
      notice: 'Load failed · showing saved changes.',
      empty: null,
    });
  });

  it.each([
    {
      state: { refreshPending: true, refreshFailed: true, refreshStatus: 'offline' as const },
      notice: 'Refreshing…',
    },
    {
      state: { refreshFailed: true, refreshStatus: 'offline' as const },
      notice: 'Refresh failed · showing saved changes.',
    },
    {
      state: { refreshStatus: 'offline' as const },
      notice: 'Offline · showing saved changes.',
    },
  ])('prioritizes "$notice" over a saved-read failure', ({ state, notice }) => {
    expect(messages({ ...state, savedReadFailed: true })).toEqual({ notice, empty: null });
  });

  it('distinguishes a missing saved snapshot from an unsuccessful saved read', () => {
    expect(messages({ snapshot: null }).empty).toBe('No saved changes yet.');
    expect(messages({ snapshot: undefined, savedReadFailed: true }).empty).toBe(
      'Could not load saved changes.'
    );
    expect(messages({ snapshot: undefined, savedReadPending: true }).empty).toBe(
      'Loading saved changes…'
    );
  });

  it('reports an initial read failure even if the subsequent refresh also fails', () => {
    expect(messages({ snapshot: undefined, savedReadFailed: true, refreshFailed: true })).toEqual({
      notice: 'Refresh failed.',
      empty: 'Could not load saved changes.',
    });
  });

  it('reports an empty successful summary without repeating its timestamp', () => {
    expect(messages({ snapshot: { ...snapshot, files: [] } })).toEqual({
      notice: null,
      empty: 'No changes.',
    });
  });

  it('does not call a truncated summary clean when all entries were omitted', () => {
    expect(messages({ snapshot: { ...snapshot, files: [], truncated: true } }).empty).toBeNull();
  });

  it('distinguishes an offline sandbox with no saved summary', () => {
    expect(messages({ snapshot: null, refreshStatus: 'offline' })).toEqual({
      notice: 'Sandbox offline.',
      empty: 'No saved changes yet.',
    });
  });
});

describe('groupWorktreeChangesByDirectory', () => {
  it('does not create empty folder groups', () => {
    expect(groupWorktreeChangesByDirectory([])).toEqual([]);
  });

  it('groups only direct siblings under their complete parent paths', () => {
    const files: WorktreeChangesFile[] = [
      'src/b.ts',
      'src/nested/a.ts',
      'README',
      'src/a.ts',
      'tests/src/a.ts',
    ].map(path => ({ ...snapshot.files[0], path }));

    expect(groupWorktreeChangesByDirectory(files)).toEqual([
      { directory: '', files: [files[2]] },
      { directory: 'src', files: [files[3], files[0]] },
      { directory: 'src/nested', files: [files[1]] },
      { directory: 'tests/src', files: [files[4]] },
    ]);
  });

  it('sorts directories and files deterministically with repository-root files first', () => {
    const files: WorktreeChangesFile[] = [
      'z/z.ts',
      'a/z.ts',
      'Z.ts',
      'a/a.ts',
      'a.ts',
      'é/file.ts',
      'A/file.ts',
      'a/Z.ts',
    ].map(path => ({ ...snapshot.files[0], path }));
    const groups = groupWorktreeChangesByDirectory(files);

    expect(groups.map(group => group.directory)).toEqual(['', 'A', 'a', 'z', 'é']);
    expect(groups[0].files.map(file => file.path)).toEqual(['Z.ts', 'a.ts']);
    expect(groups[2].files.map(file => file.path)).toEqual(['a/Z.ts', 'a/a.ts', 'a/z.ts']);
    expect(groupWorktreeChangesByDirectory(files.toReversed())).toEqual(groups);
  });

  it('preserves unusual paths and metadata without mutating files or treating backslashes as separators', () => {
    const binary = Object.freeze({
      ...snapshot.files[0],
      path: '__proto__/constructor/odd\\file\t\n雪.ts',
      binary: true,
      countsComplete: false,
    });
    const root = Object.freeze({
      ...snapshot.files[0],
      path: 'root\\file\t\n雪.ts',
      tracked: false,
    });
    const dotfile = Object.freeze({ ...snapshot.files[0], path: '.changeset/fix.md' });
    const files = Object.freeze([binary, root, dotfile]);
    const groups = groupWorktreeChangesByDirectory(files);

    expect(groups).toEqual([
      { directory: '', files: [root] },
      { directory: '.changeset', files: [dotfile] },
      { directory: '__proto__/constructor', files: [binary] },
    ]);
    expect(groups[2].files[0]).toBe(binary);
    expect(files).toEqual([binary, root, dotfile]);
  });

  it('keeps a deleted file distinct from added files in a folder with the same name', () => {
    const deleted: WorktreeChangesFile = {
      ...snapshot.files[0],
      path: 'a',
      status: 'deleted',
      additions: 0,
    };
    const added: WorktreeChangesFile = {
      ...snapshot.files[0],
      path: 'a/b',
      status: 'added',
      deletions: 0,
      tracked: false,
    };

    expect(groupWorktreeChangesByDirectory([added, deleted])).toEqual([
      { directory: '', files: [deleted] },
      { directory: 'a', files: [added] },
    ]);
  });
});

describe('resolveWorktreeChangesSelection', () => {
  const file = (path: string): WorktreeChangesFile => ({ ...snapshot.files[0], path });
  const a = file('src/a.ts');
  const b = file('src/b.ts');

  it('selects the first file in flat list order when nothing is selected', () => {
    expect(resolveWorktreeChangesSelection(null, [b])).toBe('src/b.ts');
    expect(resolveWorktreeChangesSelection(null, [b, a])).toBe('src/a.ts');
  });

  it('keeps a still-present selection and follows the list when it vanishes', () => {
    expect(resolveWorktreeChangesSelection('src/b.ts', [a, b])).toBe('src/b.ts');
    expect(resolveWorktreeChangesSelection('src/b.ts', [a])).toBe('src/a.ts');
    expect(resolveWorktreeChangesSelection('src/a.ts', [a, b])).toBe('src/a.ts');
  });

  it('clears the selection for an empty list', () => {
    expect(resolveWorktreeChangesSelection('src/a.ts', [])).toBeNull();
    expect(resolveWorktreeChangesSelection(null, [])).toBeNull();
  });

  it('prefers repository-root files over lexicographically smaller nested paths', () => {
    const nested: WorktreeChangesFile = { ...a, path: 'a/a.ts', scope: 'against-base-branch' };
    const root: WorktreeChangesFile = { ...a, path: 'z.ts', scope: 'against-base-branch' };
    expect(resolveWorktreeChangesSelection(null, [nested, root])).toBe(
      getWorktreeChangesFileKey(root)
    );
  });

  it('orders fallback candidates by scope before directory and path', () => {
    const legacyNested: WorktreeChangesFile = { ...a, path: 'aaa/a.ts' };
    const committedRoot: WorktreeChangesFile = {
      ...a,
      path: 'zzz.ts',
      scope: 'against-base-branch',
    };
    const uncommittedNested: WorktreeChangesFile = {
      ...a,
      path: 'zzz/a.ts',
      scope: 'uncommitted',
    };
    expect(
      resolveWorktreeChangesSelection(null, [legacyNested, committedRoot, uncommittedNested])
    ).toBe(getWorktreeChangesFileKey(uncommittedNested));
  });

  it('ignores scope values outside the supported selection scopes', () => {
    const unsupported = {
      ...a,
      scope: 'staged' as unknown as WorktreeChangesFile['scope'],
    };
    expect(resolveWorktreeChangesSelection(null, [unsupported])).toBeNull();
    expect(resolveWorktreeChangesSelection(null, [unsupported, b])).toBe('src/b.ts');
  });

  it('reads each file path and scope only once per selection pass', () => {
    const reads = new Map<string, number>();
    const tracked = ['src/b.ts', 'a/a.ts', 'root.ts'].map((path, index) => {
      const plain: WorktreeChangesFile = {
        ...snapshot.files[0],
        path,
        scope: index === 0 ? 'uncommitted' : 'against-base-branch',
      };
      const key = getWorktreeChangesFileKey(plain);
      const trackedFile = new Proxy(plain, {
        get(target, property, receiver) {
          if (property === 'path' || property === 'scope') {
            const readKey = `${key}:${String(property)}`;
            reads.set(readKey, (reads.get(readKey) ?? 0) + 1);
          }
          return Reflect.get(target, property, receiver);
        },
      });
      return { trackedFile, key };
    });
    const selectedPath = tracked[0].key;

    expect(
      resolveWorktreeChangesSelection(
        'missing-scope\0missing-path',
        tracked.map(({ trackedFile }) => trackedFile)
      )
    ).toBe(selectedPath);
    expect([...reads.values()]).toHaveLength(tracked.length * 2);
    expect([...reads.values()].every(count => count === 1)).toBe(true);
  });

  it('does not mutate the files array', () => {
    const files = Object.freeze([b, a]) as readonly WorktreeChangesFile[];
    expect(resolveWorktreeChangesSelection(null, files)).toBe('src/a.ts');
    expect(files).toEqual([b, a]);
  });
});

describe('formatWorktreeChangesBaseBranch', () => {
  it.each([
    ['refs/remotes/origin/master', 'master'],
    ['refs/remotes/origin/main', 'main'],
    ['refs/remotes/origin/feature/a', 'feature/a'],
    ['refs/remotes/upstream/release/2026', 'release/2026'],
    ['refs/remotes/origin/origin/topic', 'origin/topic'],
    ['refs/remotes/origin/refs/remotes/upstream/topic', 'refs/remotes/upstream/topic'],
    ['main', 'main'],
    ['feature/a', 'feature/a'],
    ['refs/tags/v1', 'refs/tags/v1'],
  ])('formats %s without losing branch path segments', (baseRef, branch) => {
    expect(formatWorktreeChangesBaseBranch(baseRef)).toBe(branch);
  });
});

describe('deserializeWorktreeChangesViewMode', () => {
  it.each(['flat', 'tree'])('restores the JSON-serialized %s preference', mode => {
    expect(deserializeWorktreeChangesViewMode(JSON.stringify(mode))).toBe(mode);
  });

  it('accepts JSON whitespace around a valid preference', () => {
    expect(deserializeWorktreeChangesViewMode(' \n"tree"\t ')).toBe('tree');
  });

  it.each([
    '',
    'flat',
    'tree',
    'undefined',
    '{',
    '"tree',
    'null',
    'true',
    '1',
    '""',
    '"list"',
    '"Tree"',
    '" tree "',
    '["tree"]',
    '{"viewMode":"tree"}',
  ])('defaults to flat for invalid persisted data: %p', value => {
    expect(deserializeWorktreeChangesViewMode(value)).toBe('flat');
  });
});

describe('buildWorktreeChangesTree', () => {
  it('returns an empty tree for no changes', () => {
    expect(buildWorktreeChangesTree([])).toEqual([]);
  });

  it('groups nested paths while keeping root files and repeated names distinct', () => {
    const files: WorktreeChangesFile[] = [
      'index.ts',
      'src/index.ts',
      'src/src/index.ts',
      'tests/src/index.ts',
    ].map(path => ({ ...snapshot.files[0], path }));

    expect(buildWorktreeChangesTree(files)).toEqual([
      {
        kind: 'directory',
        name: 'src',
        path: 'src',
        children: [
          {
            kind: 'directory',
            name: 'src',
            path: 'src/src',
            children: [
              { kind: 'file', name: 'index.ts', path: 'src/src/index.ts', file: files[2] },
            ],
          },
          { kind: 'file', name: 'index.ts', path: 'src/index.ts', file: files[1] },
        ],
      },
      {
        kind: 'directory',
        name: 'tests',
        path: 'tests',
        children: [
          {
            kind: 'directory',
            name: 'src',
            path: 'tests/src',
            children: [
              { kind: 'file', name: 'index.ts', path: 'tests/src/index.ts', file: files[3] },
            ],
          },
        ],
      },
      { kind: 'file', name: 'index.ts', path: 'index.ts', file: files[0] },
    ]);
  });

  it('sorts directories first and names deterministically at every level', () => {
    const files: WorktreeChangesFile[] = [
      'z.ts',
      'beta/z.ts',
      'alpha/z.ts',
      'beta/a.ts',
      'a.ts',
      'beta/zeta/z.ts',
      'beta/alpha/z.ts',
      'Z.ts',
      'é.ts',
    ].map(path => ({ ...snapshot.files[0], path }));
    const tree = buildWorktreeChangesTree(files);

    expect(tree.map(({ kind, name }) => [kind, name])).toEqual([
      ['directory', 'alpha'],
      ['directory', 'beta'],
      ['file', 'Z.ts'],
      ['file', 'a.ts'],
      ['file', 'z.ts'],
      ['file', 'é.ts'],
    ]);
    expect(tree[1]).toMatchObject({
      children: [
        { kind: 'directory', name: 'alpha' },
        { kind: 'directory', name: 'zeta' },
        { kind: 'file', name: 'a.ts' },
        { kind: 'file', name: 'z.ts' },
      ],
    });
    expect(buildWorktreeChangesTree(files.toReversed())).toEqual(tree);
  });

  it('preserves exact paths and metadata without splitting backslashes or mutating input', () => {
    const rootFile: WorktreeChangesFile = Object.freeze({
      path: 'root\\file\t\n雪.ts',
      revision: 3,
      status: 'deleted',
      additions: 0,
      deletions: 17,
      tracked: true,
      binary: true,
      countsComplete: false,
    });
    const nestedFile: WorktreeChangesFile = Object.freeze({
      path: ' \tdir\\name\n / e\u0301\\雪\t\n.ts ',
      revision: 3,
      status: 'added',
      additions: 12,
      deletions: 0,
      tracked: false,
      binary: false,
      countsComplete: true,
    });
    const files = Object.freeze([rootFile, nestedFile]);

    expect(buildWorktreeChangesTree(files)).toEqual([
      {
        kind: 'directory',
        name: ' \tdir\\name\n ',
        path: ' \tdir\\name\n ',
        children: [
          {
            kind: 'file',
            name: ' e\u0301\\雪\t\n.ts ',
            path: nestedFile.path,
            file: nestedFile,
          },
        ],
      },
      { kind: 'file', name: rootFile.path, path: rootFile.path, file: rootFile },
    ]);
    expect(files).toEqual([rootFile, nestedFile]);
  });

  it('keeps a deleted file alongside an added child at the same directory path in either order', () => {
    const deleted: WorktreeChangesFile = {
      ...snapshot.files[0],
      path: 'a',
      status: 'deleted',
      additions: 0,
    };
    const added: WorktreeChangesFile = {
      ...snapshot.files[0],
      path: 'a/b',
      status: 'added',
      deletions: 0,
      tracked: false,
    };
    const expected: WorktreeChangesTreeNode[] = [
      {
        kind: 'directory',
        name: 'a',
        path: 'a',
        children: [{ kind: 'file', name: 'b', path: 'a/b', file: added }],
      },
      { kind: 'file', name: 'a', path: 'a', file: deleted },
    ];

    expect(buildWorktreeChangesTree([deleted, added])).toEqual(expected);
    expect(buildWorktreeChangesTree([added, deleted])).toEqual(expected);
  });

  it('treats prototype property names as ordinary path segments', () => {
    const files: WorktreeChangesFile[] = [
      '__proto__/constructor/toString',
      'constructor/__proto__',
    ].map(path => ({ ...snapshot.files[0], path }));

    expect(buildWorktreeChangesTree(files)).toEqual([
      {
        kind: 'directory',
        name: '__proto__',
        path: '__proto__',
        children: [
          {
            kind: 'directory',
            name: 'constructor',
            path: '__proto__/constructor',
            children: [
              {
                kind: 'file',
                name: 'toString',
                path: '__proto__/constructor/toString',
                file: files[0],
              },
            ],
          },
        ],
      },
      {
        kind: 'directory',
        name: 'constructor',
        path: 'constructor',
        children: [
          {
            kind: 'file',
            name: '__proto__',
            path: 'constructor/__proto__',
            file: files[1],
          },
        ],
      },
    ]);
  });
});

describe('shouldRefreshWorktreeChangesOnOpen', () => {
  const now = Date.parse('2026-08-26T12:00:00.000Z');
  const freshSnapshot = { ...snapshot, capturedAt: new Date(now).toISOString() };
  const base = {
    snapshot: freshSnapshot,
    savedReadFailed: false,
    refreshSignal: null,
    cloudAgentSessionId: 'workspace_1',
    now,
  };

  it('keeps a fresh snapshot without refreshing', () => {
    expect(shouldRefreshWorktreeChangesOnOpen(base)).toBe(false);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        refreshSignal: { cloudSessionId: 'workspace_1', revision: snapshot.revision },
      })
    ).toBe(false);
  });

  it('refreshes when the saved read failed or no snapshot exists', () => {
    expect(shouldRefreshWorktreeChangesOnOpen({ ...base, savedReadFailed: true })).toBe(true);
    expect(shouldRefreshWorktreeChangesOnOpen({ ...base, snapshot: null })).toBe(true);
    expect(shouldRefreshWorktreeChangesOnOpen({ ...base, snapshot: undefined })).toBe(true);
  });

  it('refreshes only for a newer revision announced for the same session', () => {
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        refreshSignal: { cloudSessionId: 'workspace_1', revision: snapshot.revision + 1 },
      })
    ).toBe(true);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        refreshSignal: { cloudSessionId: 'workspace_1', revision: snapshot.revision - 1 },
      })
    ).toBe(false);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        refreshSignal: { cloudSessionId: 'workspace_2', revision: snapshot.revision + 100 },
      })
    ).toBe(false);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        refreshSignal: { cloudSessionId: 'workspace_1' },
      })
    ).toBe(false);
  });

  it('refreshes when the capture time is missing, malformed, stale, or far ahead', () => {
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        snapshot: { ...freshSnapshot, capturedAt: 'not-a-date' },
      })
    ).toBe(true);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        snapshot: { ...freshSnapshot, capturedAt: '2026-08-26T11:59:29.999Z' },
      })
    ).toBe(true);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        snapshot: { ...freshSnapshot, capturedAt: '2026-08-26T12:00:30.000Z' },
      })
    ).toBe(true);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        snapshot: { ...freshSnapshot, capturedAt: '2026-08-26T12:00:29.999Z' },
      })
    ).toBe(false);
    expect(
      shouldRefreshWorktreeChangesOnOpen({
        ...base,
        maxAgeMs: WORKTREE_CHANGES_OPENING_REFRESH_MAX_AGE_MS,
        snapshot: { ...freshSnapshot, capturedAt: new Date(now - 1).toISOString() },
      })
    ).toBe(false);
  });
});

describe('groupWorktreeChangesByRepository', () => {
  const comparison = (baseRef: string) => ({
    baseRef,
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  });
  const file = (path: string): WorktreeChangesFile => ({
    path,
    revision: 3,
    status: 'modified',
    additions: 1,
    deletions: 0,
    tracked: true,
    binary: false,
    countsComplete: true,
  });
  const grouped = (
    files: string[],
    repositories: NonNullable<WorktreeChangesSnapshot['repositories']>
  ): WorktreeChangesSnapshot => ({ ...snapshot, files: files.map(file), repositories });
  const byRepository = (value: WorktreeChangesSnapshot | undefined) =>
    groupWorktreeChangesByRepository(value, value?.files ?? []);
  const web = {
    path: 'web',
    repoFullName: 'acme/web',
    comparison: comparison('origin/main'),
    truncated: false,
  };
  const api = {
    path: 'api',
    repoFullName: 'acme/api',
    comparison: comparison('origin/dev'),
    truncated: true,
  };

  it('shows the plain list for a V1 snapshot and for a single repository', () => {
    expect(byRepository(snapshot)).toBeNull();
    expect(byRepository(undefined)).toBeNull();
    expect(byRepository(grouped(['src/a.ts'], [{ ...web, path: '' }]))).toBeNull();
  });

  it('groups files by repository in the order the snapshot lists them', () => {
    const result = byRepository(grouped(['api/src/b.ts', 'web/a.ts', 'web/src/c.ts'], [web, api]));
    expect(result?.map(group => [group.repoFullName, group.baseRef, group.truncated])).toEqual([
      ['acme/web', 'origin/main', false],
      ['acme/api', 'origin/dev', true],
    ]);
    expect(result?.map(group => group.files.map(f => f.path))).toEqual([
      ['web/a.ts', 'web/src/c.ts'],
      ['api/src/b.ts'],
    ]);
  });

  it('does not match a path that only shares a name prefix with a repository', () => {
    expect(byRepository(grouped(['web-extra/a.ts'], [web, api]))).toBeNull();
  });

  it('groups only the given files and leaves out a repository without files', () => {
    const value = grouped(['web/a.ts', 'api/b.ts'], [web, api]);
    const result = groupWorktreeChangesByRepository(value, [file('web/a.ts')]);
    expect(result?.map(group => [group.repoFullName, group.files.map(f => f.path)])).toEqual([
      ['acme/web', ['web/a.ts']],
    ]);
  });

  it('gives a file to the repository with the longest matching path', () => {
    const nested = { ...api, path: 'web/vendor/api' };
    const result = byRepository(grouped(['web/vendor/api/x.ts', 'web/y.ts'], [web, nested]));
    expect(result?.map(group => group.files.map(f => f.path))).toEqual([
      ['web/y.ts'],
      ['web/vendor/api/x.ts'],
    ]);
  });
});
