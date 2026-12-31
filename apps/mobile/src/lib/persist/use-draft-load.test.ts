/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The drafts module imports the native encrypted-kv chain; the fake below is
// an in-memory Map-backed KV mirroring the real upsert/list semantics (same
// harness as drafts.test.ts).
const kvStore = new Map<string, { scope: string; k: string; v: string; updatedAt: number }>();
let nextUpdatedAt = 1;

const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn(() => false),
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  getItems: vi.fn(
    async (_scope: string, _keys: readonly string[]): Promise<Map<string, string>> => new Map()
  ),
  setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
  removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
  removeItems: vi.fn(async (_scope: string, _keys: readonly string[]): Promise<void> => undefined),
  listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
  countEntries: vi.fn(async (_scope: string): Promise<number> => 0),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

/* eslint-disable import/first */
import { prMergeDraftKey, prReplyDraftKey } from './drafts';
import { isMergeDraft } from './merge-draft';
import { resetReplyDraftCacheForTests } from './reply-draft-cache';
import { useFencedDraftLoad, useFencedReplyDraftLoad } from './use-draft-load';
/* eslint-enable import/first */

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

function seedStoredValue(scope: string, k: string, v: string): void {
  kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
  nextUpdatedAt += 1;
}

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  nextUpdatedAt = 1;
  resetReplyDraftCacheForTests();
  kvMock.getItem.mockImplementation(
    async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
  );
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const k of keys) {
      const entry = kvStore.get(storageKey(scope, k));
      if (entry) {
        found.set(k, entry.v);
      }
    }
    return found;
  });
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.listEntries.mockImplementation(async scope =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt)
      .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
});

afterEach(() => {
  vi.useRealTimers();
  resetReplyDraftCacheForTests();
});

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

// Mirrors the persisted shape: every field is optional, because the sheet stores
// only the fields the person authored.
type MergeDraft = { title?: string; message?: string; method?: string };

function MergeDraftHarness({
  userId,
  entityKey,
  onRender,
}: {
  userId: string | undefined;
  entityKey: string;
  onRender: (state: { settled: boolean; value: MergeDraft | null }) => void;
}) {
  const state = useFencedDraftLoad<MergeDraft>({
    userId,
    isIdentityLoading: false,
    entityKey,
    validate: isMergeDraft,
  });
  onRender(state);
  return null;
}

function StringDraftHarness({
  userId,
  entityKey,
  onRender,
}: {
  userId: string | undefined;
  entityKey: string;
  onRender: (state: { settled: boolean; value: string | null }) => void;
}) {
  const state = useFencedDraftLoad({ userId, isIdentityLoading: false, entityKey });
  onRender(state);
  return null;
}

function mountMergeHarness(
  userId: string,
  entityKey: string,
  renders: { settled: boolean; value: MergeDraft | null }[]
): TestRenderer.ReactTestRenderer {
  const rendererRef: { current: TestRenderer.ReactTestRenderer | undefined } = {
    current: undefined,
  };
  act(() => {
    rendererRef.current = TestRenderer.create(
      React.createElement(MergeDraftHarness, {
        userId,
        entityKey,
        onRender: state => {
          renders.push(state);
        },
      })
    );
  });
  if (!rendererRef.current) {
    throw new Error('renderer not created');
  }
  return rendererRef.current;
}

describe('useFencedDraftLoad generic draft shape', () => {
  it('loads an object draft with a validate guard', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    seedStoredValue('draft:u1', key, '{"title":"T","message":"M"}');
    const renders: { settled: boolean; value: MergeDraft | null }[] = [];
    act(() => {
      TestRenderer.create(
        React.createElement(MergeDraftHarness, {
          userId: 'u1',
          entityKey: key,
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });
    await flushMicrotasks();
    expect(renders.at(-1)).toEqual({ settled: true, value: { title: 'T', message: 'M' } });
  });

  it('loads a string draft with no validate argument', async () => {
    seedStoredValue('draft:u1', 'agent-composer:new', '"hello"');
    const renders: { settled: boolean; value: string | null }[] = [];
    act(() => {
      TestRenderer.create(
        React.createElement(StringDraftHarness, {
          userId: 'u1',
          entityKey: 'agent-composer:new',
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });
    await flushMicrotasks();
    expect(renders.at(-1)).toEqual({ settled: true, value: 'hello' });
  });

  it('loads null when a stored value fails the validate guard', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    seedStoredValue('draft:u1', key, '"not-an-object"');
    const renders: { settled: boolean; value: MergeDraft | null }[] = [];
    act(() => {
      TestRenderer.create(
        React.createElement(MergeDraftHarness, {
          userId: 'u1',
          entityKey: key,
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });
    await flushMicrotasks();
    expect(renders.at(-1)).toEqual({ settled: true, value: null });
  });

  it('returns the not-settled state on the entity-change render, never the stale settled value', async () => {
    const keyA = prMergeDraftKey('acme', 'kilo', 42);
    const keyB = prMergeDraftKey('acme', 'kilo', 43);
    seedStoredValue('draft:u1', keyA, '{"title":"T","message":"M"}');
    const renders: { settled: boolean; value: MergeDraft | null }[] = [];
    const renderer = mountMergeHarness('u1', keyA, renders);
    await flushMicrotasks();
    // The first generation settled with the stored value.
    expect(renders.at(-1)).toEqual({ settled: true, value: { title: 'T', message: 'M' } });
    renders.length = 0;

    // Move to a new entity: the very next render must be not-settled, not the
    // stale keyA value (which a surface would otherwise seed under keyB).
    act(() => {
      renderer.update(
        React.createElement(MergeDraftHarness, {
          userId: 'u1',
          entityKey: keyB,
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });
    expect(renders[0]).toEqual({ settled: false, value: null });
  });

  it('returns the not-settled state on the identity-change render, never the stale settled value', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    seedStoredValue('draft:u1', key, '{"title":"T","message":"M"}');
    const renders: { settled: boolean; value: MergeDraft | null }[] = [];
    const renderer = mountMergeHarness('u1', key, renders);
    await flushMicrotasks();
    expect(renders.at(-1)).toEqual({ settled: true, value: { title: 'T', message: 'M' } });
    renders.length = 0;

    act(() => {
      renderer.update(
        React.createElement(MergeDraftHarness, {
          userId: 'u2',
          entityKey: key,
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });
    expect(renders[0]).toEqual({ settled: false, value: null });
  });

  it('does not publish a stale in-flight load after the identity changes', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    seedStoredValue('draft:u1', key, '{"title":"T","message":"M"}');

    // Hold identity A's read open so its load is still in flight when the
    // identity switches to B.
    const readGate: { release: ((v: string | null) => void) | null } = { release: null };
    const readHeld = new Promise<string | null>(resolve => {
      readGate.release = resolve;
    });
    kvMock.getItem.mockImplementationOnce(async () => readHeld);

    const renders: { settled: boolean; value: MergeDraft | null }[] = [];
    const renderer = mountMergeHarness('u1', key, renders);
    // A's load is pending on the deferred read.
    expect(renders.at(-1)).toEqual({ settled: false, value: null });

    // A's read resolves, then the identity switches before the load's
    // generation check runs. The stale load must not publish A's value.
    readGate.release?.('{"title":"T","message":"M"}');

    act(() => {
      renderer.update(
        React.createElement(MergeDraftHarness, {
          userId: 'u2',
          entityKey: key,
          onRender: state => {
            renders.push(state);
          },
        })
      );
    });

    await flushMicrotasks();

    // B has no stored value. The stale A load must never publish A's value.
    expect(renders.at(-1)).toEqual({ settled: true, value: null });
  });
});

function ReplyHarness({
  userId,
  entityKey,
  onRender,
}: {
  userId: string | undefined;
  entityKey: string;
  onRender: (state: { settled: boolean; value: string | null }) => void;
}) {
  const state = useFencedReplyDraftLoad({
    userId,
    isIdentityLoading: false,
    entityKey,
  });
  onRender(state);
  return null;
}

describe('useFencedReplyDraftLoad batching and cache', () => {
  it('batches multiple mounted replies into one getItems call and reuses warm results', async () => {
    const firstKey = prReplyDraftKey('acme', 'kilo', 42, 1);
    const secondKey = prReplyDraftKey('acme', 'kilo', 42, 2);
    const thirdKey = prReplyDraftKey('acme', 'kilo', 42, 3);
    const fourthKey = prReplyDraftKey('acme', 'kilo', 42, 4);
    const keys = [firstKey, secondKey, thirdKey, fourthKey];
    seedStoredValue('draft:u1', firstKey, JSON.stringify('one'));
    seedStoredValue('draft:u1', secondKey, JSON.stringify('two'));
    seedStoredValue('draft:u1', thirdKey, JSON.stringify('three'));
    const renders = new Map<number, { settled: boolean; value: string | null }>();

    const mountAll = () =>
      TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          ...keys.map((key, index) =>
            React.createElement(ReplyHarness, {
              userId: 'u1',
              entityKey: key,
              onRender: state => {
                renders.set(index, state);
              },
            })
          )
        )
      );

    let renderer = mountAll();
    await flushMicrotasks();

    expect([...renders.values()]).toEqual([
      { settled: true, value: 'one' },
      { settled: true, value: 'two' },
      { settled: true, value: 'three' },
      { settled: true, value: null },
    ]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', keys);
    expect(kvMock.getItem).not.toHaveBeenCalled();

    renderer.unmount();
    renders.clear();
    renderer = mountAll();
    await flushMicrotasks();

    expect([...renders.values()]).toEqual([
      { settled: true, value: 'one' },
      { settled: true, value: 'two' },
      { settled: true, value: 'three' },
      { settled: true, value: null },
    ]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('keeps provider and account values isolated across the cache', async () => {
    const baseKey = prReplyDraftKey('acme', 'kilo', 42, 1);
    const providerKey = `${baseKey}@gitlab:octocat/hello:1`;
    seedStoredValue('draft:u1', baseKey, JSON.stringify('github'));
    seedStoredValue('draft:u1', providerKey, JSON.stringify('gitlab'));
    seedStoredValue('draft:u2', baseKey, JSON.stringify('other'));

    const renders = new Map<string, { settled: boolean; value: string | null }>();
    const renderer = TestRenderer.create(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ReplyHarness, {
          userId: 'u1',
          entityKey: baseKey,
          onRender: state => {
            renders.set('u1:github', state);
          },
        }),
        React.createElement(ReplyHarness, {
          userId: 'u1',
          entityKey: providerKey,
          onRender: state => {
            renders.set('u1:gitlab', state);
          },
        }),
        React.createElement(ReplyHarness, {
          userId: 'u2',
          entityKey: baseKey,
          onRender: state => {
            renders.set('u2:github', state);
          },
        })
      )
    );
    await flushMicrotasks();

    expect(renders.get('u1:github')).toEqual({ settled: true, value: 'github' });
    expect(renders.get('u1:gitlab')).toEqual({ settled: true, value: 'gitlab' });
    expect(renders.get('u2:github')).toEqual({ settled: true, value: 'other' });
    // One batch per user scope.
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [baseKey, providerKey]);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u2', [baseKey]);
    renderer.unmount();
  });
});
