import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import type { GetWorktreeChangesOutput } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  createWorktreeReviewStore,
  worktreeReviewSavedReadOptions,
  worktreeReviewScopeKey,
  type PersistedWorktreeReviewDraft,
  type WorktreeReviewScope,
} from './worktree-review-state';
import type { WorktreeReviewEditor } from './worktree-review-bindings';
import { getWorktreeChangesQueryKey } from './worktree-changes';

jest.mock('../../../node_modules/@pierre/diffs/dist/utils/iterateOverDiff.js', () => ({
  iterateOverDiff: () => [],
}));

const sharedScope = {
  userId: 'user-a',
  organizationId: 'org-a',
  worktreeId: 'worktree-a',
  cloudAgentSessionId: 'workspace_a',
};
const sharedQueryKey = getWorktreeChangesQueryKey(sharedScope);

const reviewScope: WorktreeReviewScope = {
  userId: 'user-a',
  organizationId: undefined,
  workspaceScope: 'worktree:a',
};
const reviewAnchor: WorktreeReviewEditor['anchor'] = {
  capture: {
    ...reviewScope,
    sourceCloudAgentSessionId: 'workspace_source',
    revision: 1,
    capturedAt: '2026-09-01T10:00:00.000Z',
    comparison: {
      baseRef: 'refs/remotes/origin/main',
      mergeBase: 'a'.repeat(40),
      head: 'b'.repeat(40),
    },
  },
  path: 'src/example.ts',
  range: { side: 'additions', startLine: 1, endLine: 1 },
  quote: {
    source: 'saved-patch',
    lines: [{ lineNumber: 1, kind: 'addition', text: 'const value = 1;\n' }],
  },
};

async function flushMicrotasks() {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve();
  }
}

function savedSnapshot(revision: number): GetWorktreeChangesOutput {
  return {
    snapshot: {
      schemaVersion: 2,
      revision,
      capturedAt: '2026-09-01T10:00:00.000Z',
      comparison: {
        baseRef: 'refs/remotes/origin/main',
        mergeBase: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
      files: [],
      truncated: false,
    },
  };
}

it('accepts an empty saved capture on the shared worktree query without poisoning observers', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const reviewObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    ...worktreeReviewSavedReadOptions(async () => ({ snapshot: null }), {
      requireCapture: false,
    }),
  });
  const sharedObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    queryFn: async () => ({ snapshot: null }),
  });
  const unsubscribe = sharedObserver.subscribe(() => {});
  const result = await reviewObserver.refetch();
  expect(result.isSuccess).toBe(true);
  expect(result.isError).toBe(false);
  expect(result.data).toEqual({ snapshot: null });
  expect(client.getQueryState(sharedQueryKey)?.status).toBe('success');
  expect(sharedObserver.getCurrentResult().isSuccess).toBe(true);
  expect(sharedObserver.getCurrentResult().isError).toBe(false);
  unsubscribe();
  reviewObserver.destroy();
  sharedObserver.destroy();
  client.clear();
});

it('keeps a newer cached revision when the shared review read returns an empty capture', async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const reviewObserver = new QueryObserver<GetWorktreeChangesOutput>(client, {
    queryKey: sharedQueryKey,
    enabled: false,
    ...worktreeReviewSavedReadOptions(async () => ({ snapshot: null }), { requireCapture: false }),
  });
  client.setQueryData(sharedQueryKey, savedSnapshot(2));
  const result = await reviewObserver.refetch();
  expect(result.isSuccess).toBe(true);
  expect(result.isError).toBe(false);
  expect(result.data?.snapshot?.revision).toBe(2);
  expect(client.getQueryData<GetWorktreeChangesOutput>(sharedQueryKey)?.snapshot?.revision).toBe(2);
  reviewObserver.destroy();
  client.clear();
});

it('coalesces rapid worktree review edits and skips no-op and non-persisted updates', async () => {
  jest.useFakeTimers();
  try {
    const saves: PersistedWorktreeReviewDraft[] = [];
    let clears = 0;
    const store = createWorktreeReviewStore({
      load: async () => null,
      save: (_key, value) => {
        saves.push(value);
      },
      clear: async () => {
        clears += 1;
      },
    });
    store.getDraft(reviewScope);
    await flushMicrotasks();
    expect(store.getHydration(worktreeReviewScopeKey(reviewScope))).toBe('ready');
    saves.length = 0;
    clears = 0;

    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'a' });
    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'ab' });
    store.setOverall(reviewScope, 'first');
    store.setOverall(reviewScope, 'second');
    expect(saves).toHaveLength(0);
    expect(clears).toBe(0);

    jest.advanceTimersByTime(249);
    expect(saves).toHaveLength(0);
    jest.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(saves[0]?.editor?.text).toBe('ab');
    expect(saves[0]?.overall).toBe('second');

    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    const snapshot = store.getSnapshot();
    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'ab' });
    expect(notifications).toBe(0);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(saves).toHaveLength(1);

    store.setEditor(reviewScope, {
      anchor: { ...reviewAnchor, path: 'src/other.ts' },
      text: 'blocked',
    });
    expect(notifications).toBe(1);
    expect(store.getDraft(reviewScope).error).toMatch(/Save or discard/);
    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(clears).toBe(0);
    unsubscribe();
  } finally {
    jest.useRealTimers();
  }
});

it('serializes overlapping review writes and flushes pending debounced edits once', async () => {
  jest.useFakeTimers();
  try {
    const saves: PersistedWorktreeReviewDraft[] = [];
    const pending: Array<() => void> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const store = createWorktreeReviewStore({
      load: async () => null,
      save: (_key, value) => {
        saves.push(structuredClone(value));
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<void>(resolve => {
          pending.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
      },
      clear: async () => {},
    });
    store.getDraft(reviewScope);
    await flushMicrotasks();
    saves.length = 0;

    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'first' });
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(inFlight).toBe(1);

    store.setOverall(reviewScope, 'second');
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(inFlight).toBe(1);

    pending.shift()?.();
    await flushMicrotasks();
    expect(saves).toHaveLength(2);
    expect(maxInFlight).toBe(1);
    expect(saves[1]?.editor?.text).toBe('first');
    expect(saves[1]?.overall).toBe('second');
    expect(inFlight).toBe(1);

    store.setOverall(reviewScope, 'third');
    const flushed = store.flushPersistence();
    expect(saves).toHaveLength(2);
    pending.shift()?.();
    await flushMicrotasks();
    expect(saves).toHaveLength(3);
    expect(saves[2]?.overall).toBe('third');
    pending.shift()?.();
    await flushed;
    expect(maxInFlight).toBe(1);

    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'before save' });
    store.saveEditor(reviewScope, 'comment-saved');
    expect(saves).toHaveLength(4);
    expect(saves[3]?.comments.map(comment => comment.text)).toEqual(['before save']);
    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    expect(saves).toHaveLength(4);
    pending.shift()?.();
    await flushMicrotasks();
    expect(maxInFlight).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

it('serializes delayed discard clears before saving a newer draft and prevents stale resurrection', async () => {
  const events: string[] = [];
  const stored = new Map<string, PersistedWorktreeReviewDraft>();
  let releaseClear!: () => void;
  let clearGate = new Promise<void>(resolve => {
    releaseClear = resolve;
  });
  let holdClear = false;
  let activeSaves = 0;
  let maxConcurrentSaves = 0;
  const pendingSaves: Array<() => void> = [];
  let holdSaves = false;

  const store = createWorktreeReviewStore({
    load: async key => stored.get(key) ?? null,
    save: async (key, value) => {
      activeSaves += 1;
      maxConcurrentSaves = Math.max(maxConcurrentSaves, activeSaves);
      const label = value.comments[0]?.text ?? value.editor?.text ?? value.overall;
      events.push(`save:start:${label}`);
      if (holdSaves) {
        await new Promise<void>(resolve => {
          pendingSaves.push(resolve);
        });
      }
      stored.set(key, structuredClone(value));
      activeSaves -= 1;
      events.push(`save:done:${label}`);
    },
    clear: async key => {
      events.push('clear:start');
      if (holdClear) await clearGate;
      stored.delete(key);
      events.push('clear:done');
    },
  });
  const key = worktreeReviewScopeKey(reviewScope);
  store.getDraft(reviewScope);
  await flushMicrotasks();
  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'discarded' });
  store.saveEditor(reviewScope, 'discarded-comment');
  await store.flushPersistence();

  events.length = 0;
  holdClear = true;
  expect(store.discardDraft(reviewScope)).toBe(true);
  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'newer' });
  store.saveEditor(reviewScope, 'newer-comment');
  let flushed = false;
  const firstFlush = store.flushPersistence().then(() => {
    flushed = true;
  });
  await flushMicrotasks();
  expect(flushed).toBe(false);
  expect(events).toEqual(['clear:start']);

  releaseClear();
  await firstFlush;
  expect(events).toEqual(['clear:start', 'clear:done', 'save:start:newer', 'save:done:newer']);
  expect(stored.get(key)?.comments.map(comment => comment.id)).toEqual(['newer-comment']);

  // Also verify discardDraft during an in-flight save serializes a subsequent save after both
  // the old save and delayed clear settle, and never resurrects a discarded draft.
  events.length = 0;
  clearGate = new Promise<void>(resolve => {
    releaseClear = resolve;
  });
  holdSaves = true;
  holdClear = true;
  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'in-flight' });
  store.saveEditor(reviewScope, 'in-flight-comment');
  expect(events).toEqual(['save:start:newer']);

  expect(store.discardDraft(reviewScope)).toBe(true);
  expect(events).toEqual(['save:start:newer', 'clear:start']);

  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'after-discard' });
  store.saveEditor(reviewScope, 'after-discard-comment');
  let secondFlushed = false;
  const secondFlush = store.flushPersistence().then(() => {
    secondFlushed = true;
  });
  await flushMicrotasks();
  expect(secondFlushed).toBe(false);
  expect(events).toEqual(['save:start:newer', 'clear:start']);

  // Old save settles while clear is still pending: new save must wait for clear.
  pendingSaves.shift()?.();
  await flushMicrotasks();
  expect(secondFlushed).toBe(false);
  expect(events).toEqual(['save:start:newer', 'clear:start', 'save:done:newer']);

  // Clear finishes: now the newer draft saves and flush resolves.
  holdSaves = false;
  releaseClear();
  await secondFlush;
  expect(maxConcurrentSaves).toBe(1);
  expect(stored.get(key)?.comments.map(comment => comment.id)).toEqual(['after-discard-comment']);

  // If old save settles AFTER clear and no newer draft exists, reconciliation clears stale data.
  holdSaves = true;
  holdClear = false;
  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'stale-save' });
  store.saveEditor(reviewScope, 'stale-comment');
  expect(store.discardDraft(reviewScope)).toBe(true);
  await flushMicrotasks();
  pendingSaves.shift()?.();
  await store.flushPersistence();
  expect(stored.get(key)).toBeUndefined();
});

it('skips persistence on send delivery transitions and persists pre-hydration overlays on empty load', async () => {
  const saves: PersistedWorktreeReviewDraft[] = [];
  let clears = 0;
  let resolveLoad!: (value: PersistedWorktreeReviewDraft | null) => void;
  const loadPromise = new Promise<PersistedWorktreeReviewDraft | null>(resolve => {
    resolveLoad = resolve;
  });
  const store = createWorktreeReviewStore({
    load: () => loadPromise,
    save: (_key, value) => {
      saves.push(structuredClone(value));
    },
    clear: () => {
      clears += 1;
    },
  });
  const key = worktreeReviewScopeKey(reviewScope);
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  store.setDestination(reviewScope, 'ses_prehydrate');
  store.setOverall(reviewScope, 'Pre-hydration note');
  const notificationsBeforeHydrate = notifications;
  expect(saves).toHaveLength(0);

  resolveLoad(null);
  await flushMicrotasks();
  expect(store.getHydration(key)).toBe('ready');
  expect(notifications).toBeGreaterThan(notificationsBeforeHydrate);
  expect(saves).toHaveLength(1);
  expect(saves[0]?.destinationKiloSessionId).toBe('ses_prehydrate');
  expect(saves[0]?.overall).toBe('Pre-hydration note');

  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'Ready to send' });
  store.saveEditor(reviewScope, 'comment-1');
  await store.flushPersistence();
  const savesBeforeSend = saves.length;
  const clearsBeforeSend = clears;

  await store.send({
    scope: reviewScope,
    prepare: async () => ({ ok: false, error: 'Blocked' }),
    submit: async () => ({ status: 'rejected', error: 'Nope' }),
    isScopeCurrent: () => true,
    onAccepted: () => {},
  });
  expect(saves).toHaveLength(savesBeforeSend);
  expect(clears).toBe(clearsBeforeSend);
  expect(store.getDraft(reviewScope).error).toBe('Blocked');
  unsubscribe();
});

it('does not resurrect an accepted review when a stale save settles during clear', async () => {
  const key = worktreeReviewScopeKey(reviewScope);
  const stored = new Map<string, PersistedWorktreeReviewDraft>();
  const pendingSaves: Array<() => void> = [];
  let holdSaves = false;
  let releaseClear!: () => void;
  const clearGate = new Promise<void>(resolve => {
    releaseClear = resolve;
  });
  let holdClear = false;
  const store = createWorktreeReviewStore({
    load: async key => stored.get(key) ?? null,
    save: async (key, value) => {
      if (holdSaves) {
        await new Promise<void>(resolve => {
          pendingSaves.push(resolve);
        });
      }
      stored.set(key, structuredClone(value));
    },
    clear: async key => {
      if (holdClear) await clearGate;
      stored.delete(key);
    },
  });
  store.getDraft(reviewScope);
  await flushMicrotasks();
  store.setDestination(reviewScope, 'ses_target');
  store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'Accepted review' });
  store.saveEditor(reviewScope, 'comment-1');
  await store.flushPersistence();
  expect(stored.get(key)?.comments.map(comment => comment.id)).toEqual(['comment-1']);

  holdSaves = true;
  holdClear = true;
  store.setDestination(reviewScope, 'ses_other');
  await flushMicrotasks();
  expect(pendingSaves).toHaveLength(1);

  const sendPromise = store.send({
    scope: reviewScope,
    prepare: async () => ({ ok: true, value: {} as never }),
    submit: async () => ({ status: 'accepted', delivery: 'sent' }),
    isScopeCurrent: () => true,
    onAccepted: jest.fn(),
  });
  await flushMicrotasks();

  pendingSaves.shift()?.();
  await flushMicrotasks();
  releaseClear();
  await sendPromise;
  await flushMicrotasks();
  while (pendingSaves.length > 0) pendingSaves.shift()?.();
  await store.flushPersistence();
  expect(stored.get(key)).toBeUndefined();
});

it('bounds stalled persistence loop operations with a timeout and recovers later writes', async () => {
  jest.useFakeTimers();
  try {
    let stalled = true;
    const saves: PersistedWorktreeReviewDraft[] = [];
    const store = createWorktreeReviewStore({
      load: async () => null,
      save: (_key, value) => {
        saves.push(structuredClone(value));
        return stalled ? new Promise<void>(() => {}) : undefined;
      },
      clear: async () => {},
    });
    store.getDraft(reviewScope);
    await flushMicrotasks();
    saves.length = 0;
    store.setEditor(reviewScope, { anchor: reviewAnchor, text: 'stalled' });
    const flushed = store.flushPersistence();
    let flushedDone = false;
    void flushed.then(() => {
      flushedDone = true;
    });
    await flushMicrotasks();
    expect(flushedDone).toBe(false);
    expect(saves).toHaveLength(1);
    jest.advanceTimersByTime(3_000);
    await flushMicrotasks();
    expect(flushedDone).toBe(true);

    stalled = false;
    store.setDestination(reviewScope, 'ses_after_timeout');
    await flushMicrotasks();
    expect(saves).toHaveLength(2);
    expect(saves[1]?.destinationKiloSessionId).toBe('ses_after_timeout');
    await store.flushPersistence();
  } finally {
    jest.useRealTimers();
  }
});

it('cancels a pending hydration load when discarding a pre-hydration draft', async () => {
  let resolveLoad!: (value: PersistedWorktreeReviewDraft | null) => void;
  const loadPromise = new Promise<PersistedWorktreeReviewDraft | null>(resolve => {
    resolveLoad = resolve;
  });
  const clears: string[] = [];
  const store = createWorktreeReviewStore({
    load: () => loadPromise,
    save: async () => {},
    clear: async key => {
      clears.push(key);
    },
  });
  const key = worktreeReviewScopeKey(reviewScope);
  store.setDestination(reviewScope, 'local-destination');
  store.setOverall(reviewScope, 'Discard local overall');
  expect(store.getHydration(key)).toBe('pending');

  expect(store.discardDraft(reviewScope)).toBe(true);
  await flushMicrotasks();
  expect(store.getHydration(key)).toBe('ready');
  expect(clears).toEqual([key]);

  resolveLoad({
    version: 1,
    comments: [{ id: 'restored', anchor: reviewAnchor, text: 'Restored comment' }],
    editor: null,
    overall: 'Restored overall',
    destinationKiloSessionId: 'restored-destination',
    allowOlderCapture: true,
  });
  await flushMicrotasks();

  const draft = store.getDraft(reviewScope);
  expect(draft.comments).toEqual([]);
  expect(draft.editor).toBeNull();
  expect(draft.overall).toBe('');
  expect(draft.destinationKiloSessionId).toBeNull();
  expect(draft.allowOlderCapture).toBe(false);
  expect(clears).toEqual([key]);
});

it('passes page-owned review state and submission regressions', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=import',
      '--import',
      'tsx',
      '--test',
      join(__dirname, 'worktree-review-state.test.mts'),
    ],
    { timeout: 25_000, stdio: 'pipe', encoding: 'utf8' }
  );
  expect(result.error).toBeUndefined();
  expect({ status: result.status, output: result.stdout, error: result.stderr }).toEqual({
    status: 0,
    output: expect.any(String),
    error: '',
  });
}, 30_000);
