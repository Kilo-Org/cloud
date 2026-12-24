import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SSH_SESSION_OWNER_KEY } from '@/lib/storage-keys';

const OWNER_A = '00000000-0000-4000-8000-000000000001';
const OWNER_B = '00000000-0000-4000-8000-000000000002';

const state = vi.hoisted(() => ({
  secureStore: new Map<string, string>(),
  getItemGate: null as Promise<string | null> | null,
  onGetItem: null as (() => void) | null,
  setItemGate: null as Promise<undefined> | null,
  onSetItem: null as (() => void) | null,
  deleteError: false,
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => {
    state.onGetItem?.();
    if (state.getItemGate !== null) {
      const gate = state.getItemGate;
      state.getItemGate = null;
      return gate;
    }
    return Promise.resolve(state.secureStore.get(key) ?? null);
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    state.onSetItem?.();
    if (state.setItemGate !== null) {
      const gate = state.setItemGate;
      state.setItemGate = null;
      await gate;
    }
    state.secureStore.set(key, value);
  }),
  deleteItemAsync: vi.fn((key: string) => {
    if (state.deleteError) {
      return Promise.reject(new Error('keychain delete failed'));
    }
    state.secureStore.delete(key);
    return Promise.resolve();
  }),
}));

async function loadModules() {
  const owner = await import('./owner');
  const protectedData = await import('@/lib/protected-data');
  const SecureStore = await import('expo-secure-store');
  return { owner, protectedData, SecureStore };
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

describe('SSH session owner mirror stale-write cancellation', () => {
  it('cancels a pending record when current ownership clears while the pre-runtime lookup is in flight', async () => {
    const { owner, SecureStore } = await loadModules();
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

    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('cancels a pending record before deletion so a cleared owner is absent even when deletion fails', async () => {
    const { owner, SecureStore } = await loadModules();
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

    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY);
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it.each(['clearCurrentSshSessionOwner', 'clearSshSessionOwner'] as const)(
    'cancels a queued record superseded by %s while a verified mirror write is in flight',
    async clearName => {
      const { owner, SecureStore } = await loadModules();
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
      const cleared = owner[clearName]();
      setGate.resolve(undefined);
      await Promise.all([first, queued, cleared]);

      expect(SecureStore.setItemAsync).toHaveBeenCalledTimes(1);
      expect(SecureStore.setItemAsync).toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY, OWNER_A);
      expect(SecureStore.setItemAsync).not.toHaveBeenCalledWith(SSH_SESSION_OWNER_KEY, OWNER_B);
      expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
    }
  );

  it('cancels a deferred pre-runtime verified owner flush cleared before it runs', async () => {
    const { owner, SecureStore } = await loadModules();
    state.secureStore.set(SSH_SESSION_OWNER_KEY, OWNER_A);
    await owner.recordSshSessionOwner(OWNER_B);

    const verified = owner.markPreRuntimeSshOwnerVerified();
    const cleared = owner.clearCurrentSshSessionOwner();
    await Promise.all([verified, cleared]);

    expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    expect(state.secureStore.has(SSH_SESSION_OWNER_KEY)).toBe(false);
  });

  it('cancels a pending write when protected data becomes unavailable mid-flight', async () => {
    const { owner, protectedData, SecureStore } = await loadModules();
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
      expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
    } finally {
      protectedData.setProtectedDataAvailable(true);
    }
    expect(protectedData.isProtectedDataAvailable()).toBe(true);
  });
});
