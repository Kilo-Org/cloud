/* eslint-disable require-await, @typescript-eslint/require-await -- the fake drafts factories settle without await because they resolve immediately */
/* eslint-disable max-lines -- the persistence, hydration-race, and submit-retention suites share one drafts-mock harness in this file */
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isPendingReviewDraft,
  pendingReviewDraftKey,
  type PendingReviewItem,
  PendingReviewProvider,
  providerPendingReviewDraftKey,
  resolveProviderPendingReviewDraftKey,
  usePendingReview,
} from './pending-review-provider';

const draftsMock = vi.hoisted(() => ({
  loadDraft: vi.fn(async (): Promise<unknown> => null),
  saveDraft: vi.fn(async (): Promise<void> => undefined),
  flushDraft: vi.fn(async (): Promise<void> => undefined),
  clearDraft: vi.fn(async (): Promise<boolean> => true),
  // Mirrors the real key builder so the casing test proves the normalization
  // this module adds, not the format the drafts module owns.
  prReviewDraftKey: (owner: string, repo: string, number: number) =>
    `pr-review:${owner}/${repo}#${number}`,
}));

vi.mock('@/lib/persist/drafts', () => draftsMock);

const sentryMock = vi.hoisted(() => ({ captureException: vi.fn() }));

vi.mock('@sentry/react-native', () => sentryMock);

const appStateHandlers: ((state: string) => void)[] = [];

vi.mock('react-native', () => ({
  AppState: {
    addEventListener: (_type: string, handler: (state: string) => void) => {
      appStateHandlers.push(handler);
      return { remove: vi.fn() };
    },
  },
}));

type PendingReviewValue = ReturnType<typeof usePendingReview>;

const ITEM_A: PendingReviewItem = {
  id: 'a',
  path: 'src/a.ts',
  side: 'RIGHT',
  line: 1,
  body: 'A',
  commitSha: 'sha-1',
};
const ITEM_B: PendingReviewItem = {
  id: 'b',
  path: 'src/b.ts',
  side: 'LEFT',
  line: 2,
  body: 'B',
  commitSha: 'sha-1',
};
const ITEM_C: PendingReviewItem = {
  id: 'c',
  path: 'src/c.ts',
  side: 'RIGHT',
  line: 3,
  body: 'C',
  commitSha: 'sha-1',
};

function Consumer({ onRender }: { onRender: (value: PendingReviewValue) => void }) {
  const value = usePendingReview();
  onRender(value);
  return null;
}

function mountProvider(options: { userId?: string; draftEntityKey?: string }): {
  renderer: TestRenderer.ReactTestRenderer | undefined;
  renders: PendingReviewValue[];
  update: (next: { userId?: string; draftEntityKey?: string }) => void;
} {
  const renders: PendingReviewValue[] = [];
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  const element = (current: { userId?: string; draftEntityKey?: string }) => (
    <PendingReviewProvider userId={current.userId} draftEntityKey={current.draftEntityKey}>
      <Consumer
        onRender={value => {
          renders.push(value);
        }}
      />
    </PendingReviewProvider>
  );
  act(() => {
    renderer = TestRenderer.create(element(options));
  });
  return {
    renderer,
    renders,
    update: next => {
      act(() => {
        renderer?.update(element(next));
      });
    },
  };
}

function latest(renders: PendingReviewValue[]): PendingReviewValue {
  const last = renders.at(-1);
  if (!last) {
    throw new Error('provider has not rendered yet');
  }
  return last;
}

// Helper to produce a controllable promise without uninitialized variables
// (same shape as src/lib/hooks/use-tracking-permission-prompt.test.ts).
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let storedResolve: ((value: T) => void) | undefined = undefined;
  const promise = new Promise<T>(resolve => {
    storedResolve = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      storedResolve?.(value);
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  appStateHandlers.length = 0;
  draftsMock.loadDraft.mockResolvedValue(null);
  draftsMock.saveDraft.mockResolvedValue(undefined);
  draftsMock.flushDraft.mockResolvedValue(undefined);
  draftsMock.clearDraft.mockResolvedValue(true);
});

describe('PendingReviewProvider persistence', () => {
  it('hydrates the queue keyed by user and PR, then persists only after hydration', async () => {
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    // The load targets exactly the per-user, per-PR storage key and passes the
    // shape validator so malformed persisted values are discarded as corrupt.
    expect(draftsMock.loadDraft).toHaveBeenCalledWith(
      'u1',
      'pr-review:acme/kilo#42',
      isPendingReviewDraft
    );
    expect(latest(renders).items).toEqual([]);

    // First-write guard: the initial empty list and any pre-hydration add
    // never touch storage.
    act(() => {
      latest(renders).addComment(ITEM_C);
    });
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();

    // Hydration resolves: the stored items merge after the user's add and
    // persist exactly once, with no clear write.
    await act(async () => {
      gate.resolve([ITEM_A, ITEM_B]);
    });
    await flushMicrotasks();
    expect(latest(renders).items.map(item => item.id)).toEqual(['c', 'a', 'b']);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [
      ITEM_C,
      ITEM_A,
      ITEM_B,
    ]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();

    // A change after hydration persists the shrunken list.
    draftsMock.saveDraft.mockClear();
    act(() => {
      latest(renders).removeComment('c');
    });
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [
      ITEM_A,
      ITEM_B,
    ]);
  });

  it('stays empty without writing when hydration finds no stored draft', async () => {
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(latest(renders).items).toEqual([]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('persists a pre-hydration add exactly once when no stored draft exists', async () => {
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    act(() => {
      latest(renders).addComment(ITEM_A);
    });
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();

    await act(async () => {
      gate.resolve(null);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([ITEM_A]);
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [ITEM_A]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('settles an unedited hydration that rejects without writing', async () => {
    draftsMock.loadDraft.mockRejectedValue(new Error('storage unavailable'));
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(latest(renders).hydrated).toBe(true);
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('keeps the valid restored items and drops only the invalid ones', async () => {
    // One corrupt row must cost one comment, never the whole queued review:
    // the valid items survive, the malformed ones never reach rendering or
    // submission, and the drop is reported.
    draftsMock.loadDraft.mockResolvedValue([
      ITEM_A,
      { id: 42, path: 'a.ts' },
      'not-an-item',
      null,
      ITEM_B,
    ]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(latest(renders).items).toEqual([ITEM_A, ITEM_B]);
    expect(latest(renders).hydrated).toBe(true);
    // The filtered restore rewrites the cleaned list once so the malformed
    // rows are never re-read (or re-reported) on the next mount.
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [
      ITEM_A,
      ITEM_B,
    ]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
    expect(sentryMock.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'pending-review', 'error.operation': 'hydrate' },
      fingerprint: ['pending-review-invalid-items'],
      extra: { dropped: 3, kept: 2 },
    });
  });

  it('keeps the queue empty when every restored item is malformed', async () => {
    draftsMock.loadDraft.mockResolvedValue([{ id: 42, path: 'a.ts' }, 'not-an-item', null]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(latest(renders).items).toEqual([]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    // An all-invalid draft is cleared so it is not re-read on every mount.
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
  });

  it('clears a stored empty array on hydration', async () => {
    draftsMock.loadDraft.mockResolvedValue([]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(latest(renders).items).toEqual([]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
  });

  it('clears the persisted entry exactly once on clear()', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A, ITEM_B]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();
    expect(latest(renders).items).toHaveLength(2);

    act(() => {
      latest(renders).clear();
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
  });

  it('retries clearDraft on a later clear() after a failed removal', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    draftsMock.clearDraft.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).clear();
    });
    await flushMicrotasks();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);

    act(() => {
      latest(renders).clear();
    });
    await flushMicrotasks();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(2);

    act(() => {
      latest(renders).clear();
    });
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(2);
  });

  it('retries a failed clear from emptying the queue when clear() is called', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    draftsMock.clearDraft.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).removeComment('a');
    });
    await flushMicrotasks();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);

    act(() => {
      latest(renders).clear();
    });
    await flushMicrotasks();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(2);
  });

  it('does not clear storage on repeated or already-empty clear() calls', async () => {
    const empty = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(empty.renders).clear();
      latest(empty.renders).clear();
    });
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();

    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    const populated = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();
    act(() => {
      latest(populated.renders).clear();
    });
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    act(() => {
      latest(populated.renders).clear();
    });
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
  });

  it('clears once after a post-hydration save', async () => {
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();
    act(() => {
      latest(renders).addComment(ITEM_A);
    });
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);

    act(() => {
      latest(renders).clear();
    });
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
  });

  it('ignores post-hydration no-op mutations without writing', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).updateComment('missing', 'changed');
      latest(renders).updateComment('a', ITEM_A.body);
      latest(renders).removeComment('missing');
      latest(renders).removeComments([]);
      latest(renders).removeComments(['missing']);
    });
    expect(latest(renders).items).toEqual([ITEM_A]);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('persists updateComment only when the body actually changes', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).updateComment('a', 'updated body');
    });
    expect(latest(renders).items[0]?.body).toBe('updated body');
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [
      { ...ITEM_A, body: 'updated body' },
    ]);
  });

  it('clears once when removeComment empties the queue, then repeated clear is a no-op', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).removeComment('a');
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();

    act(() => {
      latest(renders).clear();
    });
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
  });

  it('clear() before hydration resolves wins over a late hydration result', async () => {
    // A slow hydration is still in flight when the user submits (or discards)
    // the review, which clears the queue. The late load must not merge the old
    // stored comments back into memory after the successful clear.
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    act(() => {
      latest(renders).clear();
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');

    // The stale hydration resolves with the old comments: they stay cleared.
    await act(async () => {
      gate.resolve([ITEM_A, ITEM_B]);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);

    // The cleared queue stays usable: a later user add persists even though
    // the invalidated load never applied.
    draftsMock.saveDraft.mockClear();
    act(() => {
      latest(renders).addComment(ITEM_C);
    });
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [ITEM_C]);
  });

  it('persists the shrunken list when removeComment leaves items', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A, ITEM_B]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).removeComment('a');
    });
    expect(latest(renders).items.map(item => item.id)).toEqual(['b']);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith(
      'u1',
      'pr-review:acme/kilo#42',
      expect.arrayContaining([ITEM_B])
    );
  });

  it('removeComments drops exactly the named ids and persists the remainder', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A, ITEM_B, ITEM_C]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();
    expect(latest(renders).items).toHaveLength(3);

    draftsMock.saveDraft.mockClear();
    act(() => {
      latest(renders).removeComments(['a', 'c']);
    });
    expect(latest(renders).items.map(item => item.id)).toEqual(['b']);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [ITEM_B]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('removeComments with every id clears the stored draft through the empty branch', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A, ITEM_B]);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    act(() => {
      latest(renders).removeComments(['a', 'b']);
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.clearDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
  });

  it('empty removeComments before hydration is a no-op and retains the stored draft', async () => {
    // APPROVE with an empty in-memory queue calls removeComments([]). That
    // must not invalidate hydration or mark the provider hydrated, or the
    // empty-state persistence effect would clear the stored draft and the
    // delayed load would be discarded.
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    act(() => {
      latest(renders).removeComments([]);
    });
    expect(latest(renders).items).toEqual([]);

    await act(async () => {
      gate.resolve([ITEM_A, ITEM_B]);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([ITEM_A, ITEM_B]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
  });

  it('removeComments before hydration resolves wins over a late hydration result', async () => {
    // A submit lands while hydration is still in flight: the posted ids are
    // removed, and the late load must not merge them back into the queue.
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    act(() => {
      latest(renders).addComment(ITEM_A);
      latest(renders).removeComments(['a']);
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve([ITEM_A, ITEM_B]);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).toHaveBeenCalledTimes(1);
  });

  it('removeComments before hydration persists the remaining items', async () => {
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });

    act(() => {
      latest(renders).addComment(ITEM_A);
      latest(renders).addComment(ITEM_B);
      latest(renders).removeComments(['a']);
    });
    expect(latest(renders).items).toEqual([ITEM_B]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftsMock.saveDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42', [ITEM_B]);
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();

    await act(async () => {
      gate.resolve([ITEM_A, ITEM_C]);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([ITEM_B]);
    expect(draftsMock.saveDraft).toHaveBeenCalledTimes(1);
  });

  it('clears the previous account queue when the identity changes in place', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    const { renders, update } = mountProvider({
      userId: 'u1',
      draftEntityKey: 'pr-review:acme/kilo#42',
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([ITEM_A]);
    expect(latest(renders).hydrated).toBe(true);

    draftsMock.loadDraft.mockClear();
    draftsMock.saveDraft.mockClear();
    const nextLoad = deferred<unknown>();
    draftsMock.loadDraft.mockReturnValue(nextLoad.promise);
    update({ userId: 'u2', draftEntityKey: 'pr-review:acme/kilo#42' });

    // The prior account's queue is cleared before the new hydration settles;
    // the first-write guard keeps it from ever being saved under u2.
    expect(latest(renders).items).toEqual([]);
    expect(latest(renders).hydrated).toBe(false);
    expect(draftsMock.loadDraft).toHaveBeenCalledWith(
      'u2',
      'pr-review:acme/kilo#42',
      isPendingReviewDraft
    );
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();

    await act(async () => {
      nextLoad.resolve([ITEM_C]);
    });
    await flushMicrotasks();
    expect(latest(renders).items).toEqual([ITEM_C]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
  });

  it('discards memory-only edits when the identity arrives', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_B]);
    const { renders, update } = mountProvider({ draftEntityKey: 'pr-review:acme/kilo#42' });
    expect(latest(renders).hydrated).toBe(true);
    act(() => {
      latest(renders).addComment(ITEM_A);
    });
    expect(latest(renders).items).toEqual([ITEM_A]);
    expect(draftsMock.loadDraft).not.toHaveBeenCalled();

    update({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    expect(latest(renders).items).toEqual([]);
    expect(latest(renders).hydrated).toBe(false);
    await flushMicrotasks();

    expect(latest(renders).items).toEqual([ITEM_B]);
    expect(latest(renders).hydrated).toBe(true);
    expect(draftsMock.saveDraft).not.toHaveBeenCalledWith(
      'u1',
      'pr-review:acme/kilo#42',
      expect.arrayContaining([ITEM_A])
    );
  });

  it('runs memory-only with no hydrate or persist when the userId is unknown', async () => {
    const { renders } = mountProvider({
      userId: undefined,
      draftEntityKey: 'pr-review:acme/kilo#42',
    });
    await flushMicrotasks();

    expect(draftsMock.loadDraft).not.toHaveBeenCalled();
    act(() => {
      latest(renders).addComment(ITEM_A);
      latest(renders).clear();
    });
    expect(latest(renders).items).toEqual([]);
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('runs memory-only with no hydrate or persist when the draft key is absent', async () => {
    const { renders } = mountProvider({ userId: 'u1', draftEntityKey: undefined });
    await flushMicrotasks();

    expect(draftsMock.loadDraft).not.toHaveBeenCalled();
    act(() => {
      latest(renders).addComment(ITEM_A);
      latest(renders).clear();
    });
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
    expect(draftsMock.clearDraft).not.toHaveBeenCalled();
  });

  it('never applies a hydration result that resolves after unmount', async () => {
    const gate = deferred<PendingReviewItem[] | null>();
    draftsMock.loadDraft.mockReturnValue(gate.promise);
    const { renderer } = mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    act(() => {
      renderer?.unmount();
    });

    await act(async () => {
      gate.resolve([ITEM_A, ITEM_B]);
    });
    await flushMicrotasks();
    expect(draftsMock.saveDraft).not.toHaveBeenCalled();
  });

  it('maps both owner/repo casings of one PR to a single draft key', () => {
    // The recent-PR and viewed-file stores lowercase both segments; a queue
    // reached through `Kilo-Org/cloud` must not be a different queue from the
    // one reached through `kilo-org/cloud`.
    expect(pendingReviewDraftKey('Kilo-Org', 'Cloud', 42)).toBe(
      pendingReviewDraftKey('kilo-org', 'cloud', 42)
    );
    expect(pendingReviewDraftKey('Kilo-Org', 'Cloud', 42)).toBe('pr-review:kilo-org/cloud#42');
  });

  it('flushes the pending save when the app leaves the active state', async () => {
    draftsMock.loadDraft.mockResolvedValue([ITEM_A]);
    mountProvider({ userId: 'u1', draftEntityKey: 'pr-review:acme/kilo#42' });
    await flushMicrotasks();

    expect(appStateHandlers.length).toBeGreaterThan(0);
    act(() => {
      for (const handler of appStateHandlers) {
        handler('background');
      }
    });
    expect(draftsMock.flushDraft).toHaveBeenCalledWith('u1', 'pr-review:acme/kilo#42');
  });
});

describe('providerPendingReviewDraftKey (s6, identity rule 17)', () => {
  it('keeps the legacy GitHub bytes unchanged for a github ref (migration)', () => {
    expect(
      providerPendingReviewDraftKey({
        platform: 'github',
        owner: 'octocat',
        repo: 'hello',
        number: 42,
      })
    ).toBe(pendingReviewDraftKey('octocat', 'hello', 42));
    expect(
      providerPendingReviewDraftKey({
        platform: 'github',
        owner: 'Kilo-Org',
        repo: 'Cloud',
        number: 42,
      })
    ).toBe('pr-review:kilo-org/cloud#42');
  });

  it('separates a GitLab MR from a same-triple GitHub PR queue', () => {
    const github = providerPendingReviewDraftKey({
      platform: 'github',
      owner: 'group',
      repo: 'app',
      number: 7,
    });
    const gitlab = providerPendingReviewDraftKey({
      platform: 'gitlab',
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.example.com',
    });
    expect(gitlab).not.toBe(github);
    expect(gitlab.startsWith(`${github}@`)).toBe(true);
  });

  it('separates one GitLab project reached on two instances', () => {
    const atGitlab = providerPendingReviewDraftKey({
      platform: 'gitlab',
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.com',
    });
    const atSelfManaged = providerPendingReviewDraftKey({
      platform: 'gitlab',
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.example.com',
    });
    const withoutHint = providerPendingReviewDraftKey({
      platform: 'gitlab',
      projectPath: 'group/app',
      mrIid: 7,
    });
    expect(atGitlab).not.toBe(atSelfManaged);
    // An absent hint folds to '' — deliberately NOT equal to the SaaS host.
    expect(withoutHint).not.toBe(atGitlab);
  });

  it('separates same-numbered Bitbucket PRs across workspaces', () => {
    const one = providerPendingReviewDraftKey({
      platform: 'bitbucket',
      workspace: 'acme',
      repoSlug: 'app',
      prId: 7,
    });
    const other = providerPendingReviewDraftKey({
      platform: 'bitbucket',
      workspace: 'other',
      repoSlug: 'app',
      prId: 7,
    });
    expect(one).not.toBe(other);
  });

  it('scopes non-GitHub keys by normalized organization and keeps GitHub bytes', () => {
    const gitlab = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
      instanceHint: 'https://gitlab.example.com',
    };
    const github = {
      platform: 'github' as const,
      owner: 'Group',
      repo: 'App',
      number: 7,
    };
    const personal = providerPendingReviewDraftKey(gitlab, { organizationId: null });
    const blank = providerPendingReviewDraftKey(gitlab, { organizationId: '   ' });
    const marker = providerPendingReviewDraftKey(gitlab, { organizationId: ' personal ' });
    const orgA = providerPendingReviewDraftKey(gitlab, { organizationId: ' org-1 ' });
    const orgB = providerPendingReviewDraftKey(gitlab, { organizationId: 'org-2' });

    expect(personal).toBe(blank);
    expect(personal).toBe(marker);
    expect(orgA).not.toBe(personal);
    expect(orgA).not.toBe(orgB);
    expect(personal.endsWith('@["scope",null]')).toBe(true);
    expect(orgA.endsWith('@["scope","org-1"]')).toBe(true);

    expect(providerPendingReviewDraftKey(github, { organizationId: 'org-1' })).toBe(
      pendingReviewDraftKey('Group', 'App', 7)
    );

    const bitbucket = {
      platform: 'bitbucket' as const,
      workspace: 'acme',
      repoSlug: 'app',
      prId: 7,
    };
    expect(providerPendingReviewDraftKey(bitbucket, { organizationId: 'org-1' })).not.toBe(
      providerPendingReviewDraftKey(bitbucket, { organizationId: 'org-2' })
    );
  });

  it('folds the resolved GitLab instance origin over a missing route hint', () => {
    const hintless = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
    };
    const atA = providerPendingReviewDraftKey(hintless, {
      organizationId: 'org-1',
      resolvedInstanceUrl: 'https://gitlab-a.example.com/group/app',
    });
    const atB = providerPendingReviewDraftKey(hintless, {
      organizationId: 'org-1',
      resolvedInstanceUrl: 'https://gitlab-b.example.com',
    });
    const hintedA = providerPendingReviewDraftKey(
      { ...hintless, instanceHint: 'https://gitlab-a.example.com' },
      { organizationId: 'org-1', resolvedInstanceUrl: 'https://GitLab-A.example.com/' }
    );

    expect(atA).not.toBe(atB);
    expect(atA).toBe(hintedA);
  });

  it('refuses a draft key for a GitLab MR with no unambiguous instance', () => {
    const hintless = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
    };
    expect(resolveProviderPendingReviewDraftKey(hintless, { organizationId: 'org-1' })).toBe(
      undefined
    );
    expect(
      resolveProviderPendingReviewDraftKey(hintless, {
        organizationId: 'org-1',
        resolvedInstanceUrl: '   ',
      })
    ).toBe(undefined);
    expect(
      resolveProviderPendingReviewDraftKey(
        { ...hintless, instanceHint: 'https://gitlab-a.example.com' },
        {
          organizationId: 'org-1',
          resolvedInstanceUrl: 'https://gitlab-b.example.com',
        }
      )
    ).toBe(undefined);
  });

  it('resolves a draft key when the hint or resolved instance is valid', () => {
    const hintless = {
      platform: 'gitlab' as const,
      projectPath: 'group/app',
      mrIid: 7,
    };
    const resolved = resolveProviderPendingReviewDraftKey(hintless, {
      organizationId: 'org-1',
      resolvedInstanceUrl: 'https://gitlab-a.example.com',
    });
    const hinted = resolveProviderPendingReviewDraftKey(
      { ...hintless, instanceHint: 'https://gitlab-a.example.com' },
      { organizationId: 'org-1' }
    );
    expect(resolved).toBeDefined();
    expect(resolved).toBe(hinted);
    expect(
      resolveProviderPendingReviewDraftKey(
        { platform: 'github', owner: 'Group', repo: 'App', number: 7 },
        { organizationId: 'org-1' }
      )
    ).toBe(pendingReviewDraftKey('Group', 'App', 7));
  });
});
