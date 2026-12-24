import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

const OWNER_A = '00000000-0000-4000-8000-000000000001';
const OWNER_B = '00000000-0000-4000-8000-000000000002';

const { state, getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => {
  const mirrorState = {
    secureStore: new Map<string, string>(),
    getItemGate: null as Promise<string | null> | null,
    onGetItem: null as (() => void) | null,
    setItemGate: null as Promise<undefined> | null,
    onSetItem: null as (() => void) | null,
    deleteError: false,
  };
  return {
    state: mirrorState,
    getItemAsync: vi.fn((key: string) => {
      mirrorState.onGetItem?.();
      if (mirrorState.getItemGate !== null) {
        const gate = mirrorState.getItemGate;
        mirrorState.getItemGate = null;
        return gate;
      }
      return Promise.resolve(mirrorState.secureStore.get(key) ?? null);
    }),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      mirrorState.onSetItem?.();
      if (mirrorState.setItemGate !== null) {
        const gate = mirrorState.setItemGate;
        mirrorState.setItemGate = null;
        await gate;
      }
      mirrorState.secureStore.set(key, value);
    }),
    deleteItemAsync: vi.fn((key: string) => {
      if (mirrorState.deleteError) {
        return Promise.reject(new Error('keychain delete failed'));
      }
      mirrorState.secureStore.delete(key);
      return Promise.resolve();
    }),
  };
});

vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));

async function loadModules() {
  const owner = await import('./owner');
  const protectedData = await import('@/lib/protected-data');
  return { owner, protectedData };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.secureStore.clear();
  state.getItemGate = null;
  state.onGetItem = null;
  state.setItemGate = null;
  state.onSetItem = null;
  state.deleteError = false;
});

async function expectQueuedRecordCanceled(clear: 'current' | 'all'): Promise<void> {
  const { owner } = await loadModules();
  await owner.markPreRuntimeSshOwnerVerified();
  const setStarted = Promise.withResolvers<undefined>();
  const setGate = Promise.withResolvers<undefined>();
  state.onSetItem = () => {
    setStarted.resolve(undefined);
  };
  state.setItemGate = setGate.promise;

  const first = owner.recordSshSessionOwner(OWNER_A);
  await setStarted.promise;

  const queued = owner.recordSshSessionOwner(OWNER_B);
  const cleared =
    clear === 'current' ? owner.clearCurrentSshSessionOwner() : owner.clearSshSessionOwner();
  setGate.resolve(undefined);
  await Promise.all([first, queued, cleared]);

  expect(setItemAsync).toHaveBeenCalledTimes(1);
  expect(setItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY, OWNER_A);
  expect(setItemAsync).not.toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY, OWNER_B);
  expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
}

describe('SSH session owner account publication', () => {
  it('waits for the first published account before resolving a cold-start reader', async () => {
    const { owner } = await loadModules();
    let settled = false;
    const pending = (async () => {
      const userId = await owner.waitForActiveSshAccountUserId();
      settled = true;
      return userId;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);

    owner.setActiveSshAccountUserId(OWNER_A);

    await expect(pending).resolves.toBe(OWNER_A);
    await expect(owner.waitForActiveSshAccountUserId()).resolves.toBe(OWNER_A);
  });
});

describe('SSH session owner mirror stale-write cancellation', () => {
  it('cancels a pending record when current ownership clears while the pre-runtime lookup is in flight', async () => {
    const { owner } = await loadModules();
    const getStarted = Promise.withResolvers<undefined>();
    const getGate = Promise.withResolvers<string | null>();
    state.onGetItem = () => {
      getStarted.resolve(undefined);
    };
    state.getItemGate = getGate.promise;

    const pending = owner.recordSshSessionOwner(OWNER_A);
    await getStarted.promise;

    await owner.clearCurrentSshSessionOwner();
    getGate.resolve(OWNER_A);
    await pending;

    expect(setItemAsync).not.toHaveBeenCalled();
  });

  it('cancels a pending record before deletion so a cleared owner is absent even when deletion fails', async () => {
    const { owner } = await loadModules();
    state.deleteError = true;
    const getStarted = Promise.withResolvers<undefined>();
    const getGate = Promise.withResolvers<string | null>();
    state.onGetItem = () => {
      getStarted.resolve(undefined);
    };
    state.getItemGate = getGate.promise;

    const pending = owner.recordSshSessionOwner(OWNER_A);
    await getStarted.promise;

    const cleared = owner.clearSshSessionOwner();
    getGate.resolve(OWNER_A);
    await Promise.all([pending, cleared]);

    expect(setItemAsync).not.toHaveBeenCalled();
    expect(deleteItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('cancels a queued record superseded by clearCurrentSshSessionOwner while a verified mirror write is in flight', async () => {
    await expectQueuedRecordCanceled('current');
  });

  it('cancels a queued record superseded by clearSshSessionOwner while a verified mirror write is in flight', async () => {
    await expectQueuedRecordCanceled('all');
  });

  it('cancels a deferred pre-runtime verified owner flush cleared before it runs', async () => {
    const { owner } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);
    await owner.recordSshSessionOwner(OWNER_B);

    const verified = owner.markPreRuntimeSshOwnerVerified();
    const cleared = owner.clearCurrentSshSessionOwner();
    await Promise.all([verified, cleared]);

    expect(setItemAsync).not.toHaveBeenCalled();
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('cancels a pending write when protected data becomes unavailable mid-flight', async () => {
    const { owner, protectedData } = await loadModules();
    const getStarted = Promise.withResolvers<undefined>();
    const getGate = Promise.withResolvers<string | null>();
    state.onGetItem = () => {
      getStarted.resolve(undefined);
    };
    state.getItemGate = getGate.promise;

    const pending = owner.recordSshSessionOwner(OWNER_A);
    await getStarted.promise;

    protectedData.setProtectedDataAvailable(false);
    try {
      getGate.resolve(OWNER_A);
      await pending;
      expect(setItemAsync).not.toHaveBeenCalled();
    } finally {
      protectedData.setProtectedDataAvailable(true);
    }
    expect(protectedData.isProtectedDataAvailable()).toBe(true);
  });
});
