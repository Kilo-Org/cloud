/* eslint-disable max-lines, class-methods-use-this -- one mounted suite covers account-scoped pending-share ownership, cold-start restore, and the copy/switch races; the File mock mirrors the instance-only native File surface. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PENDING_SHARE_INTENT_TTL_MS } from '@/lib/pending-share-navigation';
import {
  __resetSharePayloadStoreForTests,
  clearAccountStagedSharePayloads,
  peekSharePayload,
  persistPendingShareIdDraft,
  persistSharePayloadsNow,
  putSharePayload,
  setSharePersistUserId,
} from '@/lib/share-payload';
import {
  __resetPendingShareNavigationForTests,
  clearAccountStagedShareNavigation,
  persistShareNavigationNow,
  setPendingShareNavigation,
  takePendingShareNavigation,
} from '@/lib/share-navigation';
import { act, TestRenderer } from '@/test/renderer';

import { type PendingShareIntake, usePendingShareIntake } from './use-pending-share-intake';

vi.mock('expo-crypto', () => {
  let n = 0;
  return {
    randomUUID: () => {
      n += 1;
      return `id-${n}`;
    },
  };
});

const fileCopyGate = vi.hoisted(() => ({
  hold: false,
  pending: [] as (() => void)[],
}));

vi.mock('expo-file-system', () => ({
  // No cache copy exists in these cases, so the store never deletes one.
  File: class {
    readonly size = 0;
    uri: string;
    exists = false;
    constructor(base: { uri: string } | string, name?: string) {
      const baseUri = typeof base === 'string' ? base : base.uri;
      this.uri = name === undefined ? baseUri : `${baseUri}/${name}`;
    }
    copy = async (): Promise<void> => {
      if (fileCopyGate.hold) {
        await new Promise<void>(resolve => {
          fileCopyGate.pending.push(resolve);
        });
      }
    };
  },
  Paths: { cache: { uri: 'file:///cache/' } },
}));

const shareIntentState = vi.hoisted(() => ({
  hasShareIntent: false,
  shareIntent: {
    text: '',
    webUrl: null as string | null,
    meta: null as { title?: string } | null,
    files: [] as { path: string; fileName: string; size?: number }[],
  },
  error: null as Error | null,
  reset: vi.fn(),
}));

vi.mock('expo-share-intent', () => ({
  useShareIntentContext: () => ({
    hasShareIntent: shareIntentState.hasShareIntent,
    shareIntent: shareIntentState.shareIntent,
    resetShareIntent: shareIntentState.reset,
    error: shareIntentState.error,
  }),
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

const toastError = vi.hoisted(() => vi.fn());
const announceForAccessibility = vi.hoisted(() => vi.fn());

vi.mock('sonner-native', () => ({ toast: { error: toastError } }));
vi.mock('react-native', () => ({ AccessibilityInfo: { announceForAccessibility } }));

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

const kvStore = vi.hoisted(
  () => new Map<string, { scope: string; k: string; v: string; updatedAt: number }>()
);
const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn(() => false),
  getItem: vi.fn((_scope: string, _k: string): Promise<string | null> => Promise.resolve(null)),
  getItems: vi.fn((_scope: string, _keys: readonly string[]): Promise<Map<string, string>> =>
    Promise.resolve(new Map())
  ),
  setItem: vi.fn((_scope: string, _k: string, _v: string): Promise<void> =>
    Promise.resolve(undefined)
  ),
  removeItem: vi.fn((_scope: string, _k: string): Promise<void> => Promise.resolve(undefined)),
  removeItemIfValue: vi.fn((_scope: string, _k: string, _v: string): Promise<boolean> =>
    Promise.resolve(false)
  ),
  removeItems: vi.fn((_scope: string, _keys: readonly string[]): Promise<void> =>
    Promise.resolve(undefined)
  ),
  listEntries: vi.fn((_scope: string): Promise<{ k: string; updatedAt: number }[]> =>
    Promise.resolve([])
  ),
  countEntries: vi.fn((_scope: string): Promise<number> => Promise.resolve(0)),
  listOldestKeys: vi.fn(
    (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> =>
      Promise.resolve([])
  ),
  listBlankStringCandidates: vi.fn(
    (
      _scope: string,
      _after: { k: string; updatedAt: number } | null,
      _limit: number
    ): Promise<{ k: string; v: string; updatedAt: number }[]> => Promise.resolve([])
  ),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

let nextUpdatedAt = 1;

function armDraftStorage(): void {
  kvStore.clear();
  nextUpdatedAt = 1;
  kvMock.getItem.mockImplementation((scope, k) =>
    Promise.resolve(kvStore.get(storageKey(scope, k))?.v ?? null)
  );
  kvMock.setItem.mockImplementation((scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
    return Promise.resolve();
  });
  kvMock.removeItem.mockImplementation((scope, k) => {
    kvStore.delete(storageKey(scope, k));
    return Promise.resolve();
  });
  kvMock.getItems.mockImplementation((scope, keys) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const entry = kvStore.get(storageKey(scope, key));
      if (entry) {
        found.set(key, entry.v);
      }
    }
    return Promise.resolve(found);
  });
  kvMock.removeItemIfValue.mockImplementation((scope, k, v) => {
    const key = storageKey(scope, k);
    const entry = kvStore.get(key);
    if (entry?.v === v) {
      kvStore.delete(key);
      return Promise.resolve(true);
    }
    return Promise.resolve(false);
  });
  kvMock.removeItems.mockImplementation((scope, keys) => {
    for (const key of keys) {
      kvStore.delete(storageKey(scope, key));
    }
    return Promise.resolve();
  });
  const rowsForScope = (scope: string) =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt || (a.k < b.k ? -1 : Number(a.k > b.k)));
  kvMock.listEntries.mockImplementation(scope =>
    Promise.resolve(rowsForScope(scope).map(entry => ({ k: entry.k, updatedAt: entry.updatedAt })))
  );
  kvMock.countEntries.mockImplementation(scope => Promise.resolve(rowsForScope(scope).length));
  kvMock.listOldestKeys.mockImplementation((scope, limit) =>
    Promise.resolve(
      rowsForScope(scope)
        .slice(0, limit)
        .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
    )
  );
  kvMock.listBlankStringCandidates.mockImplementation((scope, after, limit) =>
    Promise.resolve(
      rowsForScope(scope)
        .filter(entry => {
          try {
            const parsed: unknown = JSON.parse(entry.v);
            return typeof parsed === 'string' && !/[!-~]/.test(parsed);
          } catch {
            return false;
          }
        })
        .filter(
          entry =>
            after === null ||
            entry.updatedAt > after.updatedAt ||
            (entry.updatedAt === after.updatedAt && entry.k > after.k)
        )
        .slice(0, limit)
        .map(entry => ({ k: entry.k, v: entry.v, updatedAt: entry.updatedAt }))
    )
  );
}

type MountProps = { userId: string | undefined; isShellReady: boolean; hasSession: boolean };

function Harness(props: MountProps) {
  control = usePendingShareIntake(props);
  return null;
}

function harnessElement(props: MountProps) {
  return <Harness {...props} />;
}

function setShare(text: string): void {
  shareIntentState.hasShareIntent = true;
  shareIntentState.shareIntent = { text, webUrl: null, meta: null, files: [] };
}

function unmount(renderer: TestRenderer.ReactTestRenderer): void {
  act(() => {
    renderer.unmount();
  });
}

async function seedColdStartDraft(text: string): Promise<string> {
  setSharePersistUserId('u1');
  const id = putSharePayload({ text, files: [], failedFiles: [] });
  setPendingShareNavigation({ href: `/(app)/agent-chat/new?shareId=${id}`, shareId: id });
  await persistSharePayloadsNow();
  await persistPendingShareIdDraft('u1', id);
  await persistShareNavigationNow();
  __resetSharePayloadStoreForTests();
  __resetPendingShareNavigationForTests();
  return id;
}

let control: PendingShareIntake | undefined = undefined;

function currentControl(): PendingShareIntake {
  if (!control) {
    throw new Error('hook never rendered');
  }
  return control;
}

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

async function settle(): Promise<void> {
  await tick();
  await tick();
  await tick();
  await tick();
  await tick();
  await tick();
}

async function mount(
  userId: string | undefined,
  isShellReady = true,
  hasSession = userId !== undefined
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(harnessElement({ userId, isShellReady, hasSession }));
  });
  await settle();
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

async function rerender(
  renderer: TestRenderer.ReactTestRenderer,
  props: { userId: string | undefined; isShellReady: boolean; hasSession: boolean }
): Promise<void> {
  act(() => {
    renderer.update(harnessElement(props));
  });
  await settle();
}

beforeEach(() => {
  __resetSharePayloadStoreForTests();
  __resetPendingShareNavigationForTests();
  armDraftStorage();
  shareIntentState.hasShareIntent = false;
  shareIntentState.shareIntent = { text: '', webUrl: null, meta: null, files: [] };
  shareIntentState.error = null;
  shareIntentState.reset.mockReset();
  fileCopyGate.hold = false;
  fileCopyGate.pending.length = 0;
  control = undefined;
  toastError.mockReset();
  announceForAccessibility.mockReset();
});

describe('usePendingShareIntake accessibility announcements', () => {
  it('announces a provider read failure to assistive technology', async () => {
    shareIntentState.error = new Error('native read failed');
    const renderer = await mount('u1');

    expect(toastError).toHaveBeenCalledWith('share.couldNotReadContent', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('share.couldNotReadContent');
    unmount(renderer);
  });

  it('announces a share normalize failure to assistive technology', async () => {
    const unreadableIntent = { text: 'hello', webUrl: null, meta: null };
    Object.defineProperty(unreadableIntent, 'files', {
      get() {
        throw new Error('unreadable');
      },
    });
    shareIntentState.hasShareIntent = true;
    shareIntentState.shareIntent =
      unreadableIntent as unknown as typeof shareIntentState.shareIntent;
    const renderer = await mount('u1');

    expect(toastError).toHaveBeenCalledWith('share.couldNotReadContent', undefined);
    expect(announceForAccessibility).toHaveBeenCalledWith('share.couldNotReadContent');
    unmount(renderer);
  });
});

describe('usePendingShareIntake account scoping', () => {
  it('stamps a cold-start account share with its owner and drops it on sign-out', async () => {
    setShare('shared body');

    const renderer = await mount('u1');

    const shareId = currentControl().pendingShareId;
    expect(shareId).not.toBeNull();
    expect(peekSharePayload(shareId ?? '')?.text).toBe('shared body');

    setPendingShareNavigation({
      href: `/(app)/agent-chat/new?shareId=${shareId ?? ''}`,
      shareId,
    });

    // Sign-out boundary: the staged share, queued destination, and pending
    // slot all belong to the departing account and leave together.
    act(() => {
      clearAccountStagedSharePayloads();
      clearAccountStagedShareNavigation();
    });
    await settle();

    expect(currentControl().pendingShareId).toBeNull();
    expect(peekSharePayload(shareId ?? '')).toBeNull();
    expect(takePendingShareNavigation()).toBeNull();

    unmount(renderer);
  });

  it('restores the account draft and pending slot on an offline cold start', async () => {
    const id = await seedColdStartDraft('cold start');

    const renderer = await mount('u1');

    expect(currentControl().pendingShareId).toBe(id);
    expect(peekSharePayload(id)?.text).toBe('cold start');
    expect(takePendingShareNavigation()).toEqual({
      href: `/(app)/agent-chat/new?shareId=${id}`,
      shareId: id,
    });

    unmount(renderer);
  });

  it('restores cold-start share drafts with one batched storage read', async () => {
    const id = await seedColdStartDraft('cold start batch');
    vi.clearAllMocks();

    const renderer = await mount('u1');

    expect(currentControl().pendingShareId).toBe(id);
    expect(peekSharePayload(id)?.text).toBe('cold start batch');
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [
      'pending-share-id',
      'share-payloads',
      'share-navigation',
    ]);
    expect(kvMock.getItem).not.toHaveBeenCalled();

    unmount(renderer);
  });

  it('does not restore another account draft on a cold start', async () => {
    const id = await seedColdStartDraft('belongs to u1');

    const renderer = await mount('u2');

    expect(currentControl().pendingShareId).toBeNull();
    expect(peekSharePayload(id)).toBeNull();
    expect(takePendingShareNavigation()).toBeNull();

    unmount(renderer);
  });

  it('does not ingest a signed-out share until an account resolves, then stamps and drops it', async () => {
    setShare('signed out');

    const renderer = await mount(undefined, false, false);

    expect(currentControl().pendingShareId).toBeNull();
    expect(shareIntentState.reset).not.toHaveBeenCalled();
    expect(kvStore.size).toBe(0);

    // A fresh signed-out share survives the sign-in flow and ingests once the
    // signed-in account resolves.
    await rerender(renderer, { userId: 'u1', isShellReady: true, hasSession: true });

    const shareId = currentControl().pendingShareId;
    expect(shareId).not.toBeNull();
    expect(peekSharePayload(shareId ?? '')?.text).toBe('signed out');
    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);

    act(() => {
      clearAccountStagedSharePayloads();
    });
    await settle();

    expect(currentControl().pendingShareId).toBeNull();
    expect(peekSharePayload(shareId ?? '')).toBeNull();

    unmount(renderer);
  });

  it('does not ingest while the session has no resolved userId', async () => {
    setShare('no owner');

    const renderer = await mount(undefined, true, true);

    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    unmount(renderer);
  });

  it('resets and fences an uningested intent on direct account switch', async () => {
    setShare('belongs to u1');

    const renderer = await mount('u1', false, true);
    expect(currentControl().pendingShareId).toBeNull();
    expect(shareIntentState.reset).not.toHaveBeenCalled();

    // u2 signs in while u1's share is still pending in the provider.
    await rerender(renderer, { userId: 'u2', isShellReady: true, hasSession: true });

    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);
    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    unmount(renderer);
  });

  it('resets and fences an uningested intent on sign-out with a resolved userId', async () => {
    setShare('belongs to u1');

    const renderer = await mount('u1', false, true);

    await rerender(renderer, { userId: undefined, isShellReady: false, hasSession: false });
    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);

    // The next account signs in in the same process; the discarded intent must
    // not be ingested into it.
    await rerender(renderer, { userId: 'u2', isShellReady: true, hasSession: true });

    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);
    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    unmount(renderer);
  });

  it('resets and fences an uningested intent when a session signs out before userId resolves', async () => {
    setShare('unresolved owner');

    const renderer = await mount(undefined, true, true);
    expect(shareIntentState.reset).not.toHaveBeenCalled();

    await rerender(renderer, { userId: undefined, isShellReady: false, hasSession: false });
    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);

    await rerender(renderer, { userId: 'u2', isShellReady: true, hasSession: true });

    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);
    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    unmount(renderer);
  });

  it('drops an in-flight share whose copy settles after the account boundary', async () => {
    fileCopyGate.hold = true;
    setShare('copy in flight');
    shareIntentState.shareIntent = {
      text: 'copy in flight',
      webUrl: null,
      meta: null,
      files: [{ path: 'file:///incoming/photo.jpg', fileName: 'photo.jpg', size: 1 }],
    };

    const renderer = await mount('u1', true, true);
    await vi.waitFor(() => {
      expect(fileCopyGate.pending).toHaveLength(1);
    });

    // The boundary runs while the copy is still pending and the hook still
    // renders the departing account, as a sign-out or direct switch does.
    act(() => {
      clearAccountStagedSharePayloads();
    });
    await act(async () => {
      for (const release of fileCopyGate.pending.splice(0)) {
        release();
      }
      await Promise.resolve();
    });
    await settle();

    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    // The next account signs in after the boundary: the dropped share must not
    // open its gate and no draft may carry it across.
    await rerender(renderer, { userId: 'u2', isShellReady: true, hasSession: true });
    expect(shareIntentState.reset).toHaveBeenCalledTimes(1);
    expect(currentControl().pendingShareId).toBeNull();
    expect(kvStore.size).toBe(0);

    unmount(renderer);
  });

  it('clears a share staged after the boundary before the next account opens the gate', async () => {
    setShare('staged after boundary');

    const renderer = await mount('u1', false, true);
    act(() => {
      clearAccountStagedSharePayloads();
    });

    // The old account's props are still rendered, so its share ingests after
    // the boundary's synchronous clear.
    await rerender(renderer, { userId: 'u1', isShellReady: true, hasSession: true });
    const shareId = currentControl().pendingShareId;
    expect(shareId).not.toBeNull();

    await rerender(renderer, { userId: 'u2', isShellReady: true, hasSession: true });

    expect(currentControl().pendingShareId).toBeNull();
    expect(peekSharePayload(shareId ?? '')).toBeNull();

    unmount(renderer);
  });

  it('drops an uningested signed-out share after the pending-share TTL', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      setShare('stale');

      const renderer = await mount(undefined, false, false);
      expect(currentControl().pendingShareId).toBeNull();

      now += PENDING_SHARE_INTENT_TTL_MS + 1;
      await rerender(renderer, { userId: 'u1', isShellReady: true, hasSession: true });

      expect(shareIntentState.reset).toHaveBeenCalledTimes(1);
      expect(currentControl().pendingShareId).toBeNull();
      expect(kvStore.size).toBe(0);

      unmount(renderer);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
