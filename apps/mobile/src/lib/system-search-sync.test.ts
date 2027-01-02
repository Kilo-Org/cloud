/* eslint-disable max-lines -- one cohesive suite shares the fake bridge harness */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake platform bridge and the SecureStore mock settle synchronously */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SystemSearchUpdate } from '@/lib/native-system-search';
import { type SystemSearchCollection } from '@/lib/system-search-collect';
import {
  findingSearchDocument,
  storedSessionSearchDocument,
  type SystemSearchDocument,
} from '@/lib/system-search-entries';

// The recents reader is the only storage read in the collector graph; an empty
// list keeps every document in this suite cache-derived. The same State also
// backs the durable organization evidence used by the relaunch cases.
const secureStoreMock = vi.hoisted(() => {
  const items = new Map<string, string>();
  const state = { failNextGets: 0, failNextSets: 0 };
  return {
    items,
    state,
    getItemAsync: async (key: string) => {
      if (state.failNextGets > 0) {
        state.failNextGets -= 1;
        throw new Error('the keychain is unavailable');
      }
      return items.get(key) ?? null;
    },
    setItemAsync: async (key: string, value: string) => {
      if (state.failNextSets > 0) {
        state.failNextSets -= 1;
        throw new Error('the keychain is unavailable');
      }
      items.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      items.delete(key);
    },
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: secureStoreMock.getItemAsync,
  setItemAsync: secureStoreMock.setItemAsync,
  deleteItemAsync: secureStoreMock.deleteItemAsync,
}));

// Recents live in the encrypted KV store; an empty stateless double keeps
// reads and writes succeeding without the native SQLCipher chain and without
// carrying recents across cases.
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: async () => null,
  setItem: async () => undefined,
  clearScope: async () => undefined,
}));

// The stored-history list is the one entity these tests need: a single cached
// page, so one sync has exactly one document to plan from.
const SESSION_LIST_KEY = [
  ['cliSessionsV2', 'list'],
  { type: 'infinite', input: { organizationId: 'org-1' } },
];

const PERSONAL_SESSION_LIST_KEY = [
  ['cliSessionsV2', 'list'],
  { type: 'infinite', input: { organizationId: null } },
];

const ORGANIZATIONS_KEY = [['organizations', 'list'], { type: 'query' }];

const SESSION_ROW = {
  session_id: 'sess-1',
  organization_id: 'org-1',
  git_branch: 'feature/live',
};

/** The document the app's own route builder derives for the fixture row. */
function sessionDocument(title: string): SystemSearchDocument {
  const document = storedSessionSearchDocument({ ...SESSION_ROW, title });
  if (document === null) {
    throw new Error('the fixture session must produce a document');
  }
  return document;
}

function storedSessions(title: string) {
  return { pages: [{ cliSessions: [{ ...SESSION_ROW, title }], nextCursor: null }] };
}

const EMPTY_SESSIONS = { pages: [{ cliSessions: [], nextCursor: null }] };

const FINDINGS_KEY = [['securityAgent', 'listFindings'], { type: 'query' }, {}];

const ORG_FINDINGS_KEY = [
  ['organizations', 'securityAgent', 'listFindings'],
  { type: 'infinite', input: { organizationId: 'org-1', limit: 50, offset: 0 } },
];

function findingsPayload(id: string) {
  return { pages: [{ findings: [{ id, title: `Finding ${id}` }], totalCount: 1 }] };
}

function permissionDeniedError() {
  const error = new Error('permission denied') as Error & {
    name: string;
    data: Record<string, unknown>;
  };
  error.name = 'TRPCClientError';
  error.data = { code: 'FORBIDDEN' };
  return error;
}

function denyFindingsQuery(queryClient: QueryClient, queryKey: readonly unknown[]): void {
  const query = queryClient.getQueryCache().build(queryClient, {
    queryKey,
    queryFn: async () => undefined,
  });
  query.setState({ status: 'error', error: permissionDeniedError() });
}

function storedSessionRows(
  rows: readonly { session_id: string; title: string; updated_at?: string }[]
) {
  return {
    pages: [
      {
        cliSessions: rows.map(row => ({ ...SESSION_ROW, ...row })),
        nextCursor: null,
      },
    ],
  };
}

// The sync's trailing coalescing window: a burst of cache writes inside this
// window must produce exactly one apply.
const COALESCE_MS = 750;

/**
 * A fake platform bridge: the in-memory index moves only through
 * `applyUpdate`, exactly as the device ledger does, and `indexedFingerprints`
 * reports that same ledger back to the sync.
 */
function createBridge(options: { available?: boolean; failFirstApply?: boolean } = {}) {
  const index = new Map<string, SystemSearchDocument>();
  let failNextApply = options.failFirstApply === true;
  const applyUpdate = vi.fn<(update: SystemSearchUpdate) => Promise<void>>();
  applyUpdate.mockImplementation(async update => {
    if (failNextApply) {
      failNextApply = false;
      throw new Error('The system search index did not respond.');
    }
    for (const document of update.add) {
      index.set(document.id, document);
    }
    for (const id of update.removeIds) {
      index.delete(id);
    }
  });
  const indexedFingerprints = vi.fn<() => Promise<Record<string, string>>>();
  indexedFingerprints.mockImplementation(async () =>
    Object.fromEntries([...index].map(([id, document]) => [id, document.fingerprint]))
  );
  // The App Intents catalog, faked the way the device store behaves: a whole
  // list replaces the previous one, and the call reports whether the bytes
  // changed.
  let catalog: { id: string; title: string }[] = [];
  const replaceSessions =
    vi.fn<(entries: readonly { id: string; title: string }[]) => Promise<boolean | 'refused'>>();
  replaceSessions.mockImplementation(async entries => {
    const next = entries.map(entry => ({ id: entry.id, title: entry.title }));
    const changed = JSON.stringify(next) !== JSON.stringify(catalog);
    catalog = next;
    return changed;
  });
  return {
    available: options.available ?? true,
    index,
    applyUpdate,
    indexedFingerprints,
    /** The catalog as the device would hold it. */
    get catalog() {
      return catalog;
    },
    /** The device-side clear the privacy lock and an account boundary fire. */
    clearCatalog() {
      catalog = [];
    },
    replaceSessions,
    // The bridge surface, facing the sync through the same module the mount
    // uses — only the platform module behind it is faked.
    applySystemSearchUpdate: async (update: SystemSearchUpdate) => {
      await applyUpdate(update);
    },
    indexedSystemSearchFingerprints: async () => {
      const fingerprints = await indexedFingerprints();
      return fingerprints;
    },
  };
}

type Bridge = ReturnType<typeof createBridge>;

/**
 * The real module graph with only the platform bridge faked. `isEnabled` is
 * the module's own gate, so the absent-module case exercises it for real.
 */
async function loadHarness(bridge: Bridge) {
  vi.resetModules();
  vi.doMock('@/lib/native-system-search', () => ({
    isSystemSearchAvailable: bridge.available,
    applySystemSearchUpdate: bridge.applySystemSearchUpdate,
    indexedSystemSearchFingerprints: bridge.indexedSystemSearchFingerprints,
  }));
  const [sync, collect] = await Promise.all([
    import('@/lib/system-search-sync'),
    import('@/lib/system-search-collect'),
  ]);
  return {
    SystemSearchIndexSync: sync.SystemSearchIndexSync,
    isSystemSearchSyncEnabled: sync.isSystemSearchSyncEnabled,
    collectSystemSearchDocuments: collect.collectSystemSearchDocuments,
  };
}

type Harness = Awaited<ReturnType<typeof loadHarness>>;

function createSync(harness: Harness, bridge: Bridge, queryClient: QueryClient) {
  const report = vi.fn<(error: unknown) => void>();
  const sync = new harness.SystemSearchIndexSync({
    queryClient,
    collect: async () => harness.collectSystemSearchDocuments(queryClient),
    fingerprints: bridge.indexedSystemSearchFingerprints,
    apply: async update => {
      await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
    },
    applySessions: bridge.replaceSessions,
    report,
    isEnabled: harness.isSystemSearchSyncEnabled,
  });
  return { sync, report };
}

afterEach(() => {
  vi.useRealTimers();
  secureStoreMock.items.clear();
  secureStoreMock.state.failNextGets = 0;
  secureStoreMock.state.failNextSets = 0;
});

describe('SystemSearchIndexSync', () => {
  it('applies a seeded session row once and skips a second run', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = createSync(harness, bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.applyUpdate).toHaveBeenCalledExactlyOnceWith({
      add: [sessionDocument('Fix login bug')],
      removeIds: [],
    });
    expect(bridge.index.get(sessionDocument('Fix login bug').id)?.title).toBe('Fix login bug');

    bridge.applyUpdate.mockClear();
    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
  });

  it('applies a remove for a row the cache no longer carries', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = createSync(harness, bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('applied');
    const id = sessionDocument('Fix login bug').id;
    expect(bridge.index.has(id)).toBe(true);

    queryClient.setQueryData(SESSION_LIST_KEY, EMPTY_SESSIONS);
    await expect(sync.syncNow()).resolves.toBe('applied');

    expect(bridge.applyUpdate).toHaveBeenLastCalledWith({ add: [], removeIds: [id] });
    expect(bridge.index.has(id)).toBe(false);
  });

  it('keeps an indexed entry whose source family the cache cannot enumerate', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = createSync(harness, bridge, queryClient);

    // The findings query is absent — a cold start hydrates only some queries —
    // so its indexed entries are kept, not dropped as if the user lost them.
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.index.has(finding.id)).toBe(true);

    // Once the findings query is in the cache and successful, its absence from
    // the documents is evidence the user can no longer see the finding. The
    // screen builds the list key as `[...queryKey(), filters]`, so the
    // unfiltered filters segment sits in the third position.
    queryClient.setQueryData([['securityAgent', 'listFindings'], { type: 'query' }, {}], {
      pages: [{ findings: [], totalCount: 0 }],
    });
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.index.has(finding.id)).toBe(false);
  });

  it('keeps an indexed finding when only the bounded capacity probe is cached', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    // The findings screen also mounts `useSecurityAnalysisCapacity`, which
    // fetches `listFindings` with `{ status: 'open', limit: 1 }` under the same
    // query path. Its success enumerates no findings, so it must not be taken
    // as evidence that the indexed finding is gone.
    queryClient.setQueryData(
      [
        ['securityAgent', 'listFindings'],
        { type: 'query', input: { status: 'open', limit: 1, offset: 0 } },
      ],
      { findings: [], totalCount: 3, runningCount: 0, concurrencyLimit: 3 }
    );
    const { sync } = createSync(harness, bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.index.has(finding.id)).toBe(true);
  });

  it('evicts findings denied and removed from the cache before the debounce fires', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    denyFindingsQuery(queryClient, FINDINGS_KEY);
    queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.index.has(finding.id)).toBe(false);
    detach();
  });

  it('evicts indexed findings from a refusal while the denied query stays cached', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    denyFindingsQuery(queryClient, FINDINGS_KEY);
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.index.has(finding.id)).toBe(false);
    detach();
  });

  it('keeps a new-epoch findings denial when an older sync settles stale', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const authEpoch = await import('@/lib/auth/auth-epoch');
    let bumped = false;
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        if (!bumped) {
          bumped = true;
          authEpoch.bumpAuthEpoch();
          denyFindingsQuery(queryClient, FINDINGS_KEY);
          queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
        }
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: harness.isSystemSearchSyncEnabled,
    });
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('skipped');
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.index.has(finding.id)).toBe(false);
    detach();
  });

  it('keeps a denied source evicted across later syncs while a stale success remains cached', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'Cached item' }, 'personal');
    bridge.index.set(finding.id, finding);
    queryClient.setQueryData(
      [['securityAgent', 'listFindings'], { type: 'query' }, { status: 'open', limit: 1 }],
      findingsPayload('f-1')
    );
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    denyFindingsQuery(queryClient, FINDINGS_KEY);
    queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();
    expect(bridge.index.has(finding.id)).toBe(false);

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.index.has(finding.id)).toBe(false);
    detach();
  });

  it('retains a denied findings source for retry after a failed apply', async () => {
    vi.useFakeTimers();
    const bridge = createBridge({ failFirstApply: true });
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    denyFindingsQuery(queryClient, FINDINGS_KEY);
    queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();
    expect(bridge.index.has(finding.id)).toBe(true);

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.index.has(finding.id)).toBe(false);
    detach();
  });

  it('clears a pending findings denial on a later success event for the source', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    denyFindingsQuery(queryClient, FINDINGS_KEY);
    queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    const filteredKey = [
      ['securityAgent', 'listFindings'],
      { type: 'query' },
      { status: 'open', limit: 1 },
    ];
    const successQuery = queryClient.getQueryCache().build(queryClient, {
      queryKey: filteredKey,
      queryFn: async () => ({ pages: [{ findings: [], totalCount: 0 }] }),
    });
    successQuery.setState({
      status: 'success',
      data: { pages: [{ findings: [], totalCount: 0 }] },
    });

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.index.has(finding.id)).toBe(true);
    detach();
  });

  it('clears a pending findings denial on detach and on an auth epoch change', async () => {
    vi.useFakeTimers();
    const detachedBridge = createBridge();
    const detachedHarness = await loadHarness(detachedBridge);
    const detachedClient = new QueryClient();
    const detachedFinding = findingSearchDocument(
      { id: 'f-1', title: 'SQL injection' },
      'personal'
    );
    detachedBridge.index.set(detachedFinding.id, detachedFinding);
    const detached = createSync(detachedHarness, detachedBridge, detachedClient);
    const detach = detached.sync.attach();
    denyFindingsQuery(detachedClient, FINDINGS_KEY);
    detach();
    detachedClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    await expect(detached.sync.syncNow()).resolves.toBe('skipped');
    expect(detachedBridge.index.has(detachedFinding.id)).toBe(true);

    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const finding = findingSearchDocument({ id: 'f-1', title: 'SQL injection' }, 'personal');
    bridge.index.set(finding.id, finding);
    const { sync } = createSync(harness, bridge, queryClient);
    const epochDetach = sync.attach();
    denyFindingsQuery(queryClient, FINDINGS_KEY);
    queryClient.removeQueries({ queryKey: FINDINGS_KEY, exact: true });
    const authEpoch = await import('@/lib/auth/auth-epoch');
    authEpoch.bumpAuthEpoch();
    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.index.has(finding.id)).toBe(true);
    epochDetach();
  });

  it('reports a rejected apply once, keeps the index, and retries on the next trigger', async () => {
    const bridge = createBridge({ failFirstApply: true });
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync, report } = createSync(harness, bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    expect(bridge.index.size).toBe(0);
    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(expect.any(Error));

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.applyUpdate).toHaveBeenCalledTimes(2);
    expect(bridge.index.get(sessionDocument('Fix login bug').id)?.title).toBe('Fix login bug');
    expect(report).toHaveBeenCalledOnce();
  });

  it('makes no native call at all when the module is absent', async () => {
    const bridge = createBridge({ available: false });
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = createSync(harness, bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
  });

  it('skips while a sign-out teardown is in flight', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = createSync(harness, bridge, queryClient);
    const signOut = await import('@/lib/auth/sign-out-state');

    signOut.setSignOutActive(true);
    try {
      await expect(sync.syncNow()).resolves.toBe('skipped');
      expect(bridge.applyUpdate).not.toHaveBeenCalled();
    } finally {
      signOut.setSignOutActive(false);
    }
  });

  it('skips a write whose collect spanned a sign-out', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const signOut = await import('@/lib/auth/sign-out-state');
    const report = vi.fn<(error: unknown) => void>();
    // The gate is read once before the collect and again before the write; the
    // sign-out begins while the collect is in flight, and the teardown fires
    // its own native clear, which this run's plan must not undo.
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        signOut.setSignOutActive(true);
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report,
      isEnabled: harness.isSystemSearchSyncEnabled,
    });

    try {
      await expect(sync.syncNow()).resolves.toBe('skipped');
      expect(bridge.applyUpdate).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();
    } finally {
      signOut.setSignOutActive(false);
    }
  });

  it('skips a write whose collect spanned an account switch', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const authEpoch = await import('@/lib/auth/auth-epoch');
    // A sign-out that finished (or a newer sign-in) moves the auth epoch while
    // the collect is in flight: the gate is open again by then, so only the
    // epoch fence can refuse this run's now-stale documents.
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        authEpoch.bumpAuthEpoch();
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: harness.isSystemSearchSyncEnabled,
    });

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
  });

  it('coalesces a burst of cache events into one apply', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('First title'));
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Second title'));
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Third title'));
    expect(bridge.applyUpdate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    const id = sessionDocument('Third title').id;
    expect(bridge.index.get(id)?.title).toBe('Third title');
    detach();
  });

  it('runs a sustained burst without waiting for it to end', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    // A cache write every 300 ms re-arms the 750 ms trailing timer every time,
    // so a trailing-only debounce never fires while the stream lasts. The
    // writes are scheduled on the fake clock so the loop itself never awaits.
    for (let tick = 0; tick < 18; tick += 1) {
      setTimeout(() => {
        queryClient.setQueryData(SESSION_LIST_KEY, storedSessions(`Burst ${tick}`));
      }, tick * 300);
    }
    // Stop just past the 5000 ms maximum-wait deadline, before the trailing
    // timer re-armed by the last write (5100 + 750 ms) and before the previous
    // write's own trailing timer (4800 + 750 ms) could fire. Only the max-wait
    // cap can have applied a sync by now, so this fails if the cap is removed.
    await vi.advanceTimersByTimeAsync(18 * 300);
    await sync.getRunQueue();

    expect(bridge.applyUpdate).toHaveBeenCalled();
    expect(bridge.index.size).toBeGreaterThan(0);
    detach();
  });

  it('drops the cache subscription on detach', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();
    detach();

    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.applyUpdate).not.toHaveBeenCalled();
  });

  it('ignores cache events from queries outside the indexed families', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const collect = vi.fn(async () => harness.collectSystemSearchDocuments(queryClient));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect,
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: harness.isSystemSearchSyncEnabled,
    });
    const detach = sync.attach();

    // Chat transcript and other unrelated queries stream cache writes all the
    // time; they must never arm the sync timer or read the index ledger.
    queryClient.setQueryData([['chat', 'messages'], { type: 'query' }], { messages: ['hi'] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS * 2);
    await sync.getRunQueue();

    expect(collect).not.toHaveBeenCalled();
    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    detach();
  });

  it('ignores non-data cache events on indexed families', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const collect = vi.fn(async () => harness.collectSystemSearchDocuments(queryClient));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect,
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: harness.isSystemSearchSyncEnabled,
    });
    const detach = sync.attach();

    const query = queryClient.getQueryCache().find({ queryKey: SESSION_LIST_KEY });
    query?.invalidate();
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(collect).not.toHaveBeenCalled();
    detach();
  });

  it('skips a pending scheduled run after an explicit sync already synced that state', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const { sync } = createSync(harness, bridge, queryClient);
    const detach = sync.attach();

    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.indexedFingerprints.mockClear();

    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
    detach();
  });

  it('schedules a sync when the stored PR recents change', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const collect = vi.fn(async () => harness.collectSystemSearchDocuments(queryClient));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect,
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: harness.isSystemSearchSyncEnabled,
    });
    const detach = sync.attach();

    const recents = await import('@/lib/pr-review/recent-prs');
    await recents.upsertRecentPr({
      owner: 'octocat',
      repo: 'hello-world',
      number: 42,
      title: 'Hello PR',
      lastOpenedAt: 1_700_000_000_000,
    });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(collect).toHaveBeenCalledOnce();
    detach();
  });

  it('starts the fingerprint read before document collection settles', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const documents = Promise.withResolvers<SystemSearchCollection>();
    const collect = vi.fn(async () => documents.promise);
    const fingerprints = vi.fn(async () => ({}));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect,
      fingerprints,
      apply: async () => undefined,
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: () => true,
    });

    const syncRun = sync.syncNow();
    await Promise.resolve();
    expect(collect).toHaveBeenCalledOnce();
    expect(fingerprints).toHaveBeenCalledOnce();

    documents.resolve({
      documents: [],
      sessions: null,
      observedSources: new Set(),
      accessibleOrganizations: null,
    });
    await expect(syncRun).resolves.toBe('skipped');
  });

  it('reports a failed fingerprint read once and leaves the index untouched', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const report = vi.fn<(error: unknown) => void>();
    const apply = vi.fn(async () => undefined);
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => ({
        documents: [],
        sessions: null,
        observedSources: new Set(),
        accessibleOrganizations: null,
      }),
      fingerprints: async () => {
        throw new Error('The system search ledger did not respond.');
      },
      apply,
      report,
      isEnabled: () => true,
    });

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('reports a failed collection once and leaves the index untouched', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const report = vi.fn<(error: unknown) => void>();
    const apply = vi.fn(async () => undefined);
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        throw new Error('The search collection did not settle.');
      },
      fingerprints: async () => ({}),
      apply,
      report,
      isEnabled: () => true,
    });

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('resolves failed instead of rejecting when a dependency throws', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    const report = vi.fn<(error: unknown) => void>(() => {
      throw new Error('the reporter is broken');
    });
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => ({
        documents: [],
        sessions: null,
        observedSources: new Set(),
        accessibleOrganizations: null,
      }),
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async () => undefined,
      report,
      isEnabled: () => {
        throw new Error('the gate is broken');
      },
    });

    // A throwing gate and a throwing reporter both resolve to `failed`:
    // `syncNow` never rejects at its fire-and-forget call sites.
    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
  });
});

describe('the App Intents session catalog a run publishes', () => {
  /** A sync whose collect step runs `duringCollect` before it answers. */
  async function syncWithCatalog(
    bridge: Bridge,
    queryClient: QueryClient,
    options: {
      duringCollect?: () => void | Promise<void>;
      isIndexEnabled?: () => boolean;
      persistKnownOrganizations?: boolean;
      loadKnownCatalogOrganizations?: () => Promise<readonly string[]>;
      saveKnownCatalogOrganizations?: (organizationIds: readonly string[]) => Promise<void>;
    } = {}
  ) {
    const harness = await loadHarness(bridge);
    const knownOrganizationsStore = options.persistKnownOrganizations
      ? await import('@/lib/system-search-known-organizations')
      : null;
    const report = vi.fn<(error: unknown) => void>();
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        await options.duringCollect?.();
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedSystemSearchFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      applySessions: bridge.replaceSessions,
      loadKnownCatalogOrganizations:
        options.loadKnownCatalogOrganizations ??
        knownOrganizationsStore?.loadKnownSystemSearchOrganizations,
      saveKnownCatalogOrganizations:
        options.saveKnownCatalogOrganizations ??
        knownOrganizationsStore?.saveKnownSystemSearchOrganizations,
      report,
      isEnabled: harness.isSystemSearchSyncEnabled,
      isIndexEnabled: options.isIndexEnabled ?? (() => true),
    });
    return { sync, report };
  }

  it('publishes the run’s titles beside the index write', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);

    await expect(sync.syncNow()).resolves.toBe('applied');

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);
  });

  it('republishes the titles when only the catalog was cleared', async () => {
    // The privacy lock wipes the catalog and leaves the index ledger alone, so
    // the next run has an empty plan and still has to restore the picker.
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);

    bridge.clearCatalog();
    bridge.replaceSessions.mockClear();
    bridge.applyUpdate.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');

    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);
  });

  it('keeps the titles out of a run whose collect spanned a sign-out', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      duringCollect: async () => {
        // Imported inside the collect, after the harness reset the module
        // registry: a static import would bind the pre-reset sign-out flag and
        // the fence would never move.
        const signOut = await import('@/lib/auth/sign-out-state');
        signOut.setSignOutActive(true);
      },
    });

    try {
      await expect(sync.syncNow()).resolves.toBe('skipped');
      expect(bridge.replaceSessions).not.toHaveBeenCalled();
      expect(bridge.catalog).toEqual([]);
    } finally {
      const signOut = await import('@/lib/auth/sign-out-state');
      signOut.setSignOutActive(false);
    }
  });

  it('keeps the titles out of a run whose collect spanned an account switch', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      duringCollect: async () => {
        const authEpoch = await import('@/lib/auth/auth-epoch');
        authEpoch.bumpAuthEpoch();
      },
    });

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.replaceSessions).not.toHaveBeenCalled();
    expect(bridge.catalog).toEqual([]);
  });

  it('keeps the stored titles when no sessions read settled in the run', async () => {
    // A cold launch collects an empty cache before the stored history answers.
    // The run must not hand the device an empty catalog: that drops the titles
    // every saved shortcut resolves against.
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);

    // The next launch collects before the list has loaded again.
    queryClient.clear();
    bridge.replaceSessions.mockClear();

    await sync.syncNow();

    expect(bridge.replaceSessions).not.toHaveBeenCalled();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);
  });

  it('clears the stored titles when a settled read returns no sessions', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    queryClient.setQueryData(SESSION_LIST_KEY, { pages: [{ cliSessions: [], nextCursor: null }] });
    bridge.replaceSessions.mockClear();

    await sync.syncNow();

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('clears the stored titles when a revoked organization’s session list is cached', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
    expect(bridge.index.size).toBe(0);

    // A later settled openable read republishes normally after the clear.
    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'personal', title: 'Personal session' }]);
  });

  it('clears the stored titles when revoked organization entries are removed without its session query', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    // The session query is gone from the cache (a cold launch hydrates only a
    // subset), while the membership list settled without its organization.
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
    expect(bridge.index.size).toBe(0);
  });

  it('clears the stored titles for a cached organization finding on a fresh sync', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(ORG_FINDINGS_KEY, findingsPayload('f-1'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient, { isIndexEnabled: () => false });

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('retries a failed non-empty catalog replacement after the revoked organization leaves the cache', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);
    expect(bridge.index.has(sessionDocument('Org session').id)).toBe(false);
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'personal', title: 'Personal session' },
    ]);

    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.removeQueries({ queryKey: PERSONAL_SESSION_LIST_KEY, exact: true });
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('keeps observed organization evidence after a failed publish so membership loss still clears the catalog', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'sess-1', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient);

    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Org session' },
    ]);
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    bridge.index.clear();
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('keeps observed organization evidence when a catalog publish is refused', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient);

    bridge.replaceSessions.mockResolvedValueOnce('refused');
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Org session' },
    ]);
    expect(bridge.catalog).toEqual([{ id: 'old', title: 'Org session' }]);

    bridge.index.clear();
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('merges document organization ids into evidence when a catalog publish fails', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(ORG_FINDINGS_KEY, findingsPayload('f-1'));
    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      persistKnownOrganizations: true,
    });

    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(bridge.catalog).toEqual([{ id: 'old', title: 'Org session' }]);

    const store = await import('@/lib/system-search-known-organizations');
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual(
      expect.arrayContaining(['org-1', 'org-2'])
    );

    bridge.index.clear();
    bridge.replaceSessions.mockClear();
    const relaunchQueryClient = new QueryClient();
    relaunchQueryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    const relaunch = await syncWithCatalog(bridge, relaunchQueryClient, {
      persistKnownOrganizations: true,
    });

    await expect(relaunch.sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('does not carry organization evidence across an account change on one instance', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      persistKnownOrganizations: true,
    });
    await expect(sync.syncNow()).resolves.toBe('applied');

    const [authEpoch, store] = await Promise.all([
      import('@/lib/auth/auth-epoch'),
      import('@/lib/system-search-known-organizations'),
    ]);
    secureStoreMock.items.clear();
    authEpoch.bumpAuthEpoch();
    queryClient.clear();
    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('failed');
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual(['org-2']);
  });

  it('waits for stored organization evidence before a failed run returns', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const deferredLoad: { resolve?: (organizations: readonly string[]) => void } = {};
    const load = vi.fn(
      () =>
        new Promise<readonly string[]>(resolve => {
          deferredLoad.resolve = resolve;
        })
    );
    const queryClient = new QueryClient();
    let failCollect = true;
    const { sync, report } = await syncWithCatalog(bridge, queryClient, {
      duringCollect: () => {
        if (failCollect) {
          throw new Error('collection failed');
        }
      },
      loadKnownCatalogOrganizations: load,
    });

    const outcome: { result?: string } = {};
    const failedRun = (async () => {
      outcome.result = await sync.syncNow();
    })();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(load).toHaveBeenCalledOnce();
    expect(outcome.result).toBeUndefined();

    deferredLoad.resolve?.(['org-1']);
    await failedRun;
    expect(outcome.result).toBe('failed');
    expect(report).toHaveBeenCalledOnce();

    failCollect = false;
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(load).toHaveBeenCalledOnce();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('retries storing organization evidence after a failed write', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      persistKnownOrganizations: true,
    });
    const { SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY: key } = await import('@/lib/storage-keys');

    secureStoreMock.state.failNextSets = 1;
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(secureStoreMock.items.has(key)).toBe(false);

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(secureStoreMock.items.has(key)).toBe(true);

    const store = await import('@/lib/system-search-known-organizations');
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual(['org-1']);
  });

  it('skips rewriting unchanged organization evidence', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const save = vi.fn<(organizationIds: readonly string[]) => Promise<void>>(
      async () => undefined
    );
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      loadKnownCatalogOrganizations: async () => ['org-1'],
      saveKnownCatalogOrganizations: save,
    });

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(save).not.toHaveBeenCalled();

    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(save).toHaveBeenCalledExactlyOnceWith(['org-2']);

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(save).toHaveBeenCalledOnce();
  });

  it('preserves stored organization evidence when loading it fails', async () => {
    const { SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY: key } = await import('@/lib/storage-keys');
    const stored = JSON.stringify({ version: 1, organizations: ['org-1'] });
    secureStoreMock.items.set(key, stored);
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    secureStoreMock.state.failNextGets = 1;
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      persistKnownOrganizations: true,
    });

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(secureStoreMock.items.get(key)).toBe(stored);
  });

  it('keeps observed document organizations in memory when stored evidence cannot be loaded', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'old', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const queryClient = new QueryClient();
    queryClient.setQueryData(ORG_FINDINGS_KEY, findingsPayload('f-1'));
    secureStoreMock.state.failNextGets = 1;
    const { sync } = await syncWithCatalog(bridge, queryClient, {
      persistKnownOrganizations: true,
    });

    await expect(sync.syncNow()).resolves.toBe('applied');

    queryClient.clear();
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('treats corrupt or invalid stored organization evidence as empty', async () => {
    const [store, { SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY: key }] = await Promise.all([
      import('@/lib/system-search-known-organizations'),
      import('@/lib/storage-keys'),
    ]);
    secureStoreMock.items.set(key, 'not json');
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual([]);
    secureStoreMock.items.set(key, JSON.stringify({ version: 1, organizations: [42] }));
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual([]);
    secureStoreMock.items.set(key, JSON.stringify({ version: 2, organizations: ['org-1'] }));
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual([]);
    secureStoreMock.items.set(key, JSON.stringify({ version: 1, organizations: ['org-1'] }));
    await expect(store.loadKnownSystemSearchOrganizations()).resolves.toEqual(['org-1']);
  });

  it('clears the stored titles on a relaunch from the persisted organization evidence', async () => {
    const bridge = createBridge();
    await bridge.replaceSessions([{ id: 'sess-1', title: 'Org session' }]);
    bridge.replaceSessions.mockClear();
    const firstQueryClient = new QueryClient();
    firstQueryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    firstQueryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-1' }]);
    const first = await syncWithCatalog(bridge, firstQueryClient, {
      persistKnownOrganizations: true,
    });

    await expect(first.sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    bridge.index.clear();
    bridge.replaceSessions.mockClear();
    const relaunchQueryClient = new QueryClient();
    relaunchQueryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    const relaunch = await syncWithCatalog(bridge, relaunchQueryClient, {
      persistKnownOrganizations: true,
    });

    await expect(relaunch.sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('clears the stored titles after membership loss while the OS index is disabled', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient, { isIndexEnabled: () => false });
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('clears the stored titles after membership loss when the OS index ledger is empty', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    bridge.index.clear();
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('retries a failed catalog clear after the revoked organization leaves the cache', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    bridge.index.clear();
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    queryClient.clear();
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('publishes only openable sessions after a revocation without an empty catalog write', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    queryClient.setQueryData(PERSONAL_SESSION_LIST_KEY, {
      pages: [
        { cliSessions: [{ session_id: 'personal', title: 'Personal session' }], nextCursor: null },
      ],
    });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'personal', title: 'Personal session' },
    ]);
    expect(bridge.catalog).toEqual([{ id: 'personal', title: 'Personal session' }]);
  });

  it('retries a failed catalog clear after a revocation', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    // The next run has no index delta left, but still retries the clear.
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([]);
  });

  it('retries an empty catalog clear after the settled session list leaves the cache', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    // The membership list settled without the session query's organization,
    // so the collector's catalog is an authoritative empty list.
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));

    await expect(sync.syncNow()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);
    expect(bridge.index.size).toBe(0);

    // The session query leaves the cache before the retry, so the next run has
    // no settled sessions read and no index delta to carry the clear.
    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    bridge.replaceSessions.mockClear();

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    expect(bridge.catalog).toEqual([]);
  });

  it('keeps retrying an empty catalog clear when the publish is refused', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Org session'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    await expect(sync.syncNow()).resolves.toBe('applied');

    queryClient.removeQueries({ queryKey: SESSION_LIST_KEY, exact: true });
    queryClient.setQueryData(ORGANIZATIONS_KEY, [{ organizationId: 'org-2' }]);
    bridge.replaceSessions.mockClear();
    bridge.replaceSessions.mockResolvedValueOnce('refused');

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Org session' }]);

    // The refused clear is not cached as published; the next run still has no
    // index delta, but hands the device the empty catalog again.
    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledTimes(2);
    expect(bridge.catalog).toEqual([]);
  });

  it('skips republishing an unchanged catalog on a scheduled sync', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();
    bridge.applyUpdate.mockClear();

    // An unrelated search source changes, so the scheduled run has index work
    // to do, but the ordered session catalog is still the one already stored.
    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    expect(bridge.replaceSessions).not.toHaveBeenCalled();
    expect(bridge.catalog).toEqual([{ id: 'sess-1', title: 'Fix login bug' }]);
    detach();
  });

  it('republishes a scheduled catalog when a title, id, count, or order changes', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    const runScheduled = async () => {
      await vi.advanceTimersByTimeAsync(COALESCE_MS);
      await sync.getRunQueue();
    };

    bridge.replaceSessions.mockClear();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Renamed bug'));
    await runScheduled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Renamed bug' },
    ]);

    bridge.replaceSessions.mockClear();
    queryClient.setQueryData(
      SESSION_LIST_KEY,
      storedSessionRows([{ session_id: 'sess-2', title: 'Renamed bug' }])
    );
    await runScheduled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-2', title: 'Renamed bug' },
    ]);

    bridge.replaceSessions.mockClear();
    queryClient.setQueryData(
      SESSION_LIST_KEY,
      storedSessionRows([
        { session_id: 'sess-2', title: 'Renamed bug' },
        { session_id: 'sess-3', title: 'Third session' },
      ])
    );
    await runScheduled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-2', title: 'Renamed bug' },
      { id: 'sess-3', title: 'Third session' },
    ]);

    bridge.replaceSessions.mockClear();
    queryClient.setQueryData(
      SESSION_LIST_KEY,
      storedSessionRows([
        {
          session_id: 'sess-2',
          title: 'Renamed bug',
          updated_at: '2026-01-01T00:00:01.000Z',
        },
        {
          session_id: 'sess-3',
          title: 'Third session',
          updated_at: '2026-01-01T00:00:02.000Z',
        },
      ])
    );
    await runScheduled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-3', title: 'Third session' },
      { id: 'sess-2', title: 'Renamed bug' },
    ]);
    detach();
  });

  it('republishes a scheduled catalog after the cache TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));

    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    detach();
  });

  it('republishes a scheduled catalog after the auth epoch changes', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();
    const authEpoch = await import('@/lib/auth/auth-epoch');
    authEpoch.bumpAuthEpoch();

    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    detach();
  });

  it('republishes a scheduled catalog after detach and re-attach', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();
    detach();
    const reattach = sync.attach();

    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    reattach();
  });

  it('republishes after a failed catalog write even when the catalog is unchanged', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    await expect(sync.syncNow()).resolves.toBe('failed');
    bridge.replaceSessions.mockClear();

    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
    detach();
  });

  it('keeps the cached catalog across a scheduled null read', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('applied');
    bridge.replaceSessions.mockClear();

    queryClient.clear();
    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.replaceSessions).not.toHaveBeenCalled();

    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();
    expect(bridge.replaceSessions).not.toHaveBeenCalled();
    detach();
  });

  it('caches a settled empty catalog after publishing it once', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, EMPTY_SESSIONS);
    const { sync } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([]);
    bridge.replaceSessions.mockClear();

    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await sync.getRunQueue();

    expect(bridge.replaceSessions).not.toHaveBeenCalled();
    detach();
  });

  it('skips an unchanged foreground resume and runs after a change or failure', async () => {
    vi.useFakeTimers();
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    const detach = sync.attach();

    // A never-synced owner is not treated as current at version zero.
    await expect(sync.syncOnResume()).resolves.toBe('applied');
    bridge.applyUpdate.mockClear();
    bridge.indexedFingerprints.mockClear();
    bridge.replaceSessions.mockClear();

    // Nothing changed since the successful run.
    await expect(sync.syncOnResume()).resolves.toBe('skipped');
    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(bridge.replaceSessions).not.toHaveBeenCalled();

    // A relevant cache write advances the version and makes the resume run.
    queryClient.setQueryData(FINDINGS_KEY, findingsPayload('f-1'));
    await expect(sync.syncOnResume()).resolves.toBe('applied');
    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    bridge.applyUpdate.mockClear();
    bridge.replaceSessions.mockClear();
    bridge.indexedFingerprints.mockClear();

    // A failed run does not advance the synced version, so the next resume
    // retries the catalog publish it did not complete.
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Renamed bug'));
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));
    await expect(sync.syncOnResume()).resolves.toBe('failed');
    expect(report).toHaveBeenCalledOnce();
    bridge.replaceSessions.mockClear();
    bridge.applyUpdate.mockClear();
    await expect(sync.syncOnResume()).resolves.toBe('applied');
    expect(bridge.replaceSessions).toHaveBeenCalledOnce();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();

    // Detaching resets the synced version along with the catalog cache, so a
    // re-attached owner still runs to republish.
    detach();
    bridge.replaceSessions.mockClear();
    bridge.applyUpdate.mockClear();
    bridge.indexedFingerprints.mockClear();
    const reattach = sync.attach();
    await expect(sync.syncOnResume()).resolves.toBe('skipped');
    expect(bridge.replaceSessions).toHaveBeenCalledOnce();
    reattach();
  });

  it('still writes the index when the catalog write fails, and reports once', async () => {
    const bridge = createBridge();
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const { sync, report } = await syncWithCatalog(bridge, queryClient);
    bridge.replaceSessions.mockRejectedValueOnce(new Error('the catalog store refused'));

    await expect(sync.syncNow()).resolves.toBe('failed');

    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
    expect(bridge.catalog).toEqual([]);
  });
});

describe('gating the OS index independently of the App Intents catalog', () => {
  it('skips fingerprint reads and collection when the index is disabled without a catalog dep', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const collect = vi.fn(async () => harness.collectSystemSearchDocuments(queryClient));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect,
      fingerprints: bridge.indexedFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: () => true,
      isIndexEnabled: () => false,
    });

    await expect(sync.syncNow()).resolves.toBe('skipped');
    expect(collect).not.toHaveBeenCalled();
    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
  });

  it('publishes the session catalog while withholding the OS index', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => harness.collectSystemSearchDocuments(queryClient),
      fingerprints: bridge.indexedFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      applySessions: bridge.replaceSessions,
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: () => true,
      isIndexEnabled: () => false,
    });

    await expect(sync.syncNow()).resolves.toBe('applied');
    expect(bridge.indexedFingerprints).not.toHaveBeenCalled();
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);
  });

  it('withholds an index write whose collection spanned the index being disabled, and retries next run', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    let indexEnabled = true;
    let disableDuringCollect = true;
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        if (disableDuringCollect) {
          indexEnabled = false;
        }
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: () => true,
      isIndexEnabled: () => indexEnabled,
    });

    await expect(sync.syncOnResume()).resolves.toBe('skipped');
    expect(bridge.applyUpdate).not.toHaveBeenCalled();

    indexEnabled = true;
    disableDuringCollect = false;
    await expect(sync.syncOnResume()).resolves.toBe('applied');
    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
  });

  it('publishes the session catalog for a withheld plan and indexes on a later resume', async () => {
    const bridge = createBridge();
    const harness = await loadHarness(bridge);
    const queryClient = new QueryClient();
    queryClient.setQueryData(SESSION_LIST_KEY, storedSessions('Fix login bug'));
    let indexEnabled = true;
    let disableDuringCollect = true;
    const sync = new harness.SystemSearchIndexSync({
      queryClient,
      collect: async () => {
        if (disableDuringCollect) {
          indexEnabled = false;
        }
        return harness.collectSystemSearchDocuments(queryClient);
      },
      fingerprints: bridge.indexedFingerprints,
      apply: async update => {
        await bridge.applySystemSearchUpdate({ add: update.add, removeIds: update.remove });
      },
      applySessions: bridge.replaceSessions,
      report: vi.fn<(error: unknown) => void>(),
      isEnabled: () => true,
      isIndexEnabled: () => indexEnabled,
    });

    await expect(sync.syncOnResume()).resolves.toBe('applied');
    expect(bridge.applyUpdate).not.toHaveBeenCalled();
    expect(bridge.replaceSessions).toHaveBeenCalledExactlyOnceWith([
      { id: 'sess-1', title: 'Fix login bug' },
    ]);

    indexEnabled = true;
    disableDuringCollect = false;
    await expect(sync.syncOnResume()).resolves.toBe('applied');
    expect(bridge.applyUpdate).toHaveBeenCalledOnce();
    expect(bridge.replaceSessions).toHaveBeenCalledOnce();
  });
});
