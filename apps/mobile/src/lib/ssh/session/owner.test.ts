import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

const OWNER_A = '00000000-0000-4000-8000-000000000001';
const OWNER_B = '00000000-0000-4000-8000-000000000002';

const { state, getItemAsync, setItemAsync, deleteItemAsync } = vi.hoisted(() => {
  const mirrorState = {
    secureStore: new Map<string, string>(),
    getItemGate: null as Promise<string | null> | null,
    onGetItem: null as (() => void) | null,
    getItemError: false,
    setItemGate: null as Promise<undefined> | null,
    onSetItem: null as (() => void) | null,
    setItemError: false,
    deleteError: false,
  };
  return {
    state: mirrorState,
    getItemAsync: vi.fn((key: string) => {
      mirrorState.onGetItem?.();
      if (mirrorState.getItemError) {
        return Promise.reject(new Error('keychain read failed'));
      }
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
      if (mirrorState.setItemError) {
        throw new Error('keychain write failed');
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
  state.getItemError = false;
  state.setItemGate = null;
  state.onSetItem = null;
  state.setItemError = false;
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

describe('SSH session owner mirror redundant I/O skipping', () => {
  it('writes once for repeated identical records and writes again on an owner switch', async () => {
    const { owner } = await loadModules();
    await owner.markPreRuntimeSshOwnerVerified();

    await owner.recordSshSessionOwner(OWNER_A);
    await owner.recordSshSessionOwner(OWNER_A);
    await owner.recordSshSessionOwner(OWNER_A);
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(setItemAsync).toHaveBeenLastCalledWith(SSH_SESSION_OWNER_KEY, OWNER_A);

    await owner.recordSshSessionOwner(OWNER_B);
    expect(setItemAsync).toHaveBeenCalledTimes(2);
    expect(setItemAsync).toHaveBeenLastCalledWith(SSH_SESSION_OWNER_KEY, OWNER_B);

    await owner.recordSshSessionOwner(OWNER_A);
    expect(setItemAsync).toHaveBeenCalledTimes(3);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe(OWNER_A);
  });

  it('skips re-recording the owner loaded from the persisted mirror', async () => {
    const { owner } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);

    expect(await owner.readPreRuntimeSshSessionOwner()).toBe(OWNER_A);
    await owner.recordSshSessionOwner(OWNER_A);
    await owner.recordSshSessionOwner(OWNER_A);

    expect(setItemAsync).not.toHaveBeenCalled();
    expect(deleteItemAsync).not.toHaveBeenCalled();
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe(OWNER_A);
  });

  it('deletes once for repeated clears after the mirror is known absent', async () => {
    const { owner } = await loadModules();
    await owner.markPreRuntimeSshOwnerVerified();
    await owner.recordSshSessionOwner(OWNER_A);

    await owner.clearCurrentSshSessionOwner();
    await owner.clearCurrentSshSessionOwner();
    await owner.clearSshSessionOwner();
    await owner.clearCurrentSshSessionOwner();

    expect(deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(deleteItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('retries an identical write after a failed native write', async () => {
    const { owner } = await loadModules();
    await owner.markPreRuntimeSshOwnerVerified();
    state.setItemError = true;

    await owner.recordSshSessionOwner(OWNER_A);
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);

    state.setItemError = false;
    await owner.recordSshSessionOwner(OWNER_A);
    expect(setItemAsync).toHaveBeenCalledTimes(2);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe(OWNER_A);

    await owner.recordSshSessionOwner(OWNER_A);
    expect(setItemAsync).toHaveBeenCalledTimes(2);
  });

  it('retries an identical clear after a failed native delete', async () => {
    const { owner } = await loadModules();
    await owner.markPreRuntimeSshOwnerVerified();
    await owner.recordSshSessionOwner(OWNER_A);
    state.deleteError = true;

    await owner.clearCurrentSshSessionOwner();
    expect(deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe(OWNER_A);

    state.deleteError = false;
    await owner.clearCurrentSshSessionOwner();
    expect(deleteItemAsync).toHaveBeenCalledTimes(2);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);

    await owner.clearCurrentSshSessionOwner();
    expect(deleteItemAsync).toHaveBeenCalledTimes(2);
  });

  it('does not treat a failed initial load as a known-absent mirror', async () => {
    const { owner } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);
    state.getItemError = true;

    expect(await owner.readPreRuntimeSshSessionOwner()).toBeNull();
    await owner.markPreRuntimeSshOwnerVerified();
    state.getItemError = false;

    await owner.clearCurrentSshSessionOwner();
    expect(deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('deletes during a clear completion even when pre-runtime state was reset in memory', async () => {
    const { owner } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);
    expect(await owner.readPreRuntimeSshSessionOwner()).toBe(OWNER_A);

    const token = owner.beginSshSessionOwnerClear();
    await owner.completeSshSessionOwnerClear(token);

    expect(deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('flushes a deferred different owner once verified and skips an identical flush', async () => {
    const { owner } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);
    expect(await owner.readPreRuntimeSshSessionOwner()).toBe(OWNER_A);

    await owner.recordSshSessionOwner(OWNER_B);
    expect(setItemAsync).not.toHaveBeenCalled();

    await owner.markPreRuntimeSshOwnerVerified();
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(setItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY, OWNER_B);

    await owner.markPreRuntimeSshOwnerVerified();
    expect(setItemAsync).toHaveBeenCalledTimes(1);
    expect(state.secureStore.get(SSH_SESSION_OWNER_KEY)).toBe(OWNER_B);
  });
});
