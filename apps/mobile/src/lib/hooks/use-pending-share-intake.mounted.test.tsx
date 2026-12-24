import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

vi.mock('expo-file-system', () => ({
  // No cache copy exists in these cases, so the store never deletes one.
  File: class {
    exists = false;
  },
  Paths: { cache: { uri: 'file:///cache/' } },
}));

const shareIntentState = vi.hoisted(() => ({
  hasShareIntent: false,
  shareIntent: { text: '', webUrl: null, meta: null, files: [] },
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

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

vi.mock('sonner-native', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

const kvStore = vi.hoisted(
  () => new Map<string, { scope: string; k: string; v: string; updatedAt: number }>()
);
const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn(() => false),
  getItem: vi.fn((_scope: string, _k: string): Promise<string | null> => Promise.resolve(null)),
  setItem: vi.fn((_scope: string, _k: string, _v: string): Promise<void> =>
    Promise.resolve(undefined)
  ),
  removeItem: vi.fn((_scope: string, _k: string): Promise<void> => Promise.resolve(undefined)),
  listEntries: vi.fn((_scope: string): Promise<{ k: string; updatedAt: number }[]> =>
    Promise.resolve([])
  ),
  listEntryValues: vi.fn((_scope: string): Promise<{ k: string; v: string; updatedAt: number }[]> =>
    Promise.resolve([])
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
  kvMock.listEntries.mockImplementation(scope =>
    Promise.resolve(
      [...kvStore.values()]
        .filter(entry => entry.scope === scope)
        .toSorted((a, b) => a.updatedAt - b.updatedAt)
        .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
    )
  );
}

type HarnessProps = {
  userId: string | undefined;
  isShellReady: boolean;
  onControl: (control: PendingShareIntake) => void;
};

function Harness({ userId, isShellReady, onControl }: HarnessProps): ReactNode {
  onControl(usePendingShareIntake({ userId, isShellReady }));
  return null;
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
  isShellReady = true
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <Harness
        userId={userId}
        isShellReady={isShellReady}
        onControl={next => {
          control = next;
        }}
      />
    );
  });
  await settle();
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

beforeEach(() => {
  __resetSharePayloadStoreForTests();
  __resetPendingShareNavigationForTests();
  armDraftStorage();
  shareIntentState.hasShareIntent = false;
  shareIntentState.shareIntent = { text: '', webUrl: null, meta: null, files: [] };
  shareIntentState.error = null;
  shareIntentState.reset.mockReset();
  control = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('usePendingShareIntake account scoping', () => {
  it('stamps a cold-start account share with its owner and drops it on sign-out', async () => {
    shareIntentState.hasShareIntent = true;
    shareIntentState.shareIntent = { text: 'shared body', webUrl: null, meta: null, files: [] };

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

    act(() => {
      renderer.unmount();
    });
  });

  it('restores the account draft and pending slot on an offline cold start', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'cold start', files: [], failedFiles: [] });
    setPendingShareNavigation({ href: `/(app)/agent-chat/new?shareId=${id}`, shareId: id });
    await persistSharePayloadsNow();
    await persistPendingShareIdDraft('u1', id);
    await persistShareNavigationNow();

    // Process death: memory is gone, only the durable drafts remain.
    __resetSharePayloadStoreForTests();
    __resetPendingShareNavigationForTests();

    const renderer = await mount('u1');

    expect(currentControl().pendingShareId).toBe(id);
    expect(peekSharePayload(id)?.text).toBe('cold start');
    expect(takePendingShareNavigation()).toEqual({
      href: `/(app)/agent-chat/new?shareId=${id}`,
      shareId: id,
    });

    act(() => {
      renderer.unmount();
    });
  });

  it('does not restore another account draft on a cold start', async () => {
    setSharePersistUserId('u1');
    const id = putSharePayload({ text: 'belongs to u1', files: [], failedFiles: [] });
    setPendingShareNavigation({ href: `/(app)/agent-chat/new?shareId=${id}`, shareId: id });
    await persistSharePayloadsNow();
    await persistPendingShareIdDraft('u1', id);
    await persistShareNavigationNow();

    // Process death, then a cold start that resolves to a different account.
    __resetSharePayloadStoreForTests();
    __resetPendingShareNavigationForTests();

    const renderer = await mount('u2');

    expect(currentControl().pendingShareId).toBeNull();
    expect(peekSharePayload(id)).toBeNull();
    expect(takePendingShareNavigation()).toBeNull();

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps a signed-out share memory-only and out of account cleanup', async () => {
    shareIntentState.hasShareIntent = true;
    shareIntentState.shareIntent = { text: 'signed out', webUrl: null, meta: null, files: [] };

    const renderer = await mount(undefined);

    const shareId = currentControl().pendingShareId;
    expect(shareId).not.toBeNull();
    expect(kvStore.size).toBe(0);

    clearAccountStagedSharePayloads();

    expect(currentControl().pendingShareId).toBe(shareId);
    expect(peekSharePayload(shareId ?? '')?.text).toBe('signed out');

    act(() => {
      renderer.unmount();
    });
  });
});
