/* eslint-disable max-lines -- record transitions and legacy cleanup share one store harness. */
import * as SecureStore from 'expo-secure-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deleteAccountMetadata } from '@/lib/auth/account-metadata-write';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  _resetPickerLaunchContextReadCacheForTests,
  clearPickerLaunchContext,
  clearPickerRestoreRecord,
  consumePickerRestoreRecord,
  PICKER_LAUNCH_CONTEXT_READ_CACHE_TTL_MS,
  type PickerLaunchContext,
  readPickerLaunchContext,
  writePickerLaunchRecords,
} from './picker-launch-context';
import { PICKER_LAUNCH_CONTEXT_KEY, PICKER_RESTORE_RECORD_KEY } from '@/lib/storage-keys';

const store = new Map<string, string>();

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  }),
}));

const context: PickerLaunchContext = {
  userId: 'user-1',
  surface: 'agent-picture',
  sessionId: null,
  organizationId: null,
  launchedAt: 1_700_000_000_000,
};

const pendingRecord = {
  ...context,
  launchPending: true,
  restorePending: true,
};

async function settle(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

function storedRecord(): Record<string, unknown> {
  return JSON.parse(store.get(PICKER_LAUNCH_CONTEXT_KEY) ?? 'null');
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  setSignOutActive(false);
  _resetPickerLaunchContextReadCacheForTests();
});

afterEach(() => {
  setSignOutActive(false);
});

describe('picker launch context', () => {
  it('round-trips the picture surface so Android recovery can match it', async () => {
    await writePickerLaunchRecords(context);
    expect(await readPickerLaunchContext()).toEqual(context);

    await clearPickerLaunchContext();
    expect(await readPickerLaunchContext()).toBeNull();
    await clearPickerRestoreRecord();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('round-trips the organization a new-session launch was scoped to', async () => {
    await writePickerLaunchRecords({
      userId: 'user-1',
      surface: 'agent-new',
      sessionId: null,
      organizationId: 'org_123',
      launchedAt: 1_700_000_000_000,
    });

    expect(await readPickerLaunchContext()).toMatchObject({ organizationId: 'org_123' });
  });

  it('reads a context stored before the organization field as unscoped', async () => {
    store.set(
      PICKER_LAUNCH_CONTEXT_KEY,
      JSON.stringify({
        userId: 'user-1',
        surface: 'agent-new',
        sessionId: null,
        launchedAt: 1_700_000_000_000,
      })
    );

    expect(await readPickerLaunchContext()).toEqual({ ...context, surface: 'agent-new' });
  });

  it('reads null for a stored surface outside the union', async () => {
    store.set(
      PICKER_LAUNCH_CONTEXT_KEY,
      JSON.stringify({
        userId: 'user-1',
        surface: 'agent-unknown',
        sessionId: null,
        launchedAt: 1_700_000_000_000,
      })
    );

    expect(await readPickerLaunchContext()).toBeNull();
  });

  it('persists one canonical flattened record and never writes the legacy restore key', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));

    await writePickerLaunchRecords(context);
    await settle();

    expect(vi.mocked(SecureStore.setItemAsync).mock.calls).toEqual([
      [PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord)],
    ]);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(pendingRecord));
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('propagates a canonical write failure', async () => {
    const error = new Error('store write failed');
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(error);

    await expect(writePickerLaunchRecords(context)).rejects.toBe(error);
  });

  it('does not fail the launch write when legacy key cleanup fails', async () => {
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));

    await expect(writePickerLaunchRecords(context)).resolves.toBeUndefined();
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(pendingRecord));
  });

  it('resolves the launch write before the background legacy delete completes', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    const deleteGate = Promise.withResolvers<undefined>();
    let deleteStarted = false;
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      deleteStarted = true;
      await deleteGate.promise;
      store.delete(PICKER_RESTORE_RECORD_KEY);
    });

    await writePickerLaunchRecords(context);
    await settle();

    expect(deleteStarted).toBe(true);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(pendingRecord));
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(true);

    deleteGate.resolve(undefined);
    await settle();

    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('keeps later canonical work behind the background legacy cleanup', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    const deleteGate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      await deleteGate.promise;
      store.delete(PICKER_RESTORE_RECORD_KEY);
    });

    await writePickerLaunchRecords(context);
    await settle();
    vi.mocked(SecureStore.setItemAsync).mockClear();
    vi.mocked(SecureStore.getItemAsync).mockClear();

    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    let writeSettled = false;
    const pendingWrite = (async () => {
      await writePickerLaunchRecords(fresh);
      writeSettled = true;
    })();
    let readSettled = false;
    const pendingRead = (async () => {
      await readPickerLaunchContext();
      readSettled = true;
    })();
    await settle();

    expect(writeSettled).toBe(false);
    expect(readSettled).toBe(false);
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(vi.mocked(SecureStore.getItemAsync)).not.toHaveBeenCalled();

    deleteGate.resolve(undefined);
    await Promise.all([pendingWrite, pendingRead]);

    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
  });

  it('does not delete the canonical key when clearing an absent record', async () => {
    await clearPickerLaunchContext();

    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('retires only the launch side and leaves the restore side pending', async () => {
    const scoped: PickerLaunchContext = { ...context, organizationId: 'org_123' };
    await writePickerLaunchRecords(scoped);

    await clearPickerLaunchContext();

    expect(await readPickerLaunchContext()).toBeNull();
    expect(storedRecord()).toMatchObject({ launchPending: false, restorePending: true });
    expect(await consumePickerRestoreRecord()).toEqual(scoped);
    await settle();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('retires only the restore side and leaves the launch side pending', async () => {
    const scoped: PickerLaunchContext = { ...context, organizationId: 'org_123' };
    await writePickerLaunchRecords(scoped);

    await clearPickerRestoreRecord();

    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(storedRecord()).toMatchObject({ launchPending: true, restorePending: false });
    expect(await readPickerLaunchContext()).toEqual(scoped);

    await clearPickerLaunchContext();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('leaves a newer launch pending when a late clear belongs to the older launch', async () => {
    await writePickerLaunchRecords(context);
    const fresh: PickerLaunchContext = {
      ...context,
      sessionId: 'session-2',
      launchedAt: context.launchedAt + 1,
    };
    await writePickerLaunchRecords(fresh);

    await clearPickerRestoreRecord(context);

    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
    expect(await consumePickerRestoreRecord()).toEqual(fresh);
    await settle();
  });

  it('orders a concurrent launch write behind an in-flight clear', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    const { promise: writeStarted, resolve: markWrite } = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (_key, value) => {
      markWrite(undefined);
      await gate.promise;
      store.set(PICKER_LAUNCH_CONTEXT_KEY, value);
    });
    const clearing = clearPickerRestoreRecord(context);
    await writeStarted;
    const fresh: PickerLaunchContext = {
      ...context,
      sessionId: 'session-2',
      launchedAt: context.launchedAt + 1,
    };
    const writing = writePickerLaunchRecords(fresh);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    gate.resolve(undefined);
    await Promise.all([clearing, writing]);
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
  });

  it('clears a legacy raw launch context without disturbing its legacy restore side', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(context));
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));

    await clearPickerLaunchContext();

    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('propagates a clear failure so Android recovery retries', async () => {
    await writePickerLaunchRecords(context);
    await clearPickerRestoreRecord();
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));

    await expect(clearPickerLaunchContext()).rejects.toThrow('delete failed');
    expect(storedRecord()).toMatchObject({ launchPending: true, restorePending: false });
  });

  it('propagates a flag update failure so Android recovery retries', async () => {
    await writePickerLaunchRecords(context);
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('flag write failed'));

    await expect(clearPickerLaunchContext()).rejects.toThrow('flag write failed');
    expect(storedRecord()).toMatchObject({ launchPending: true, restorePending: true });
  });

  it('leaves a newer launch pending when a late clear is fenced to the older launch', async () => {
    await writePickerLaunchRecords(context);
    const fresh: PickerLaunchContext = {
      ...context,
      sessionId: 'session-2',
      launchedAt: context.launchedAt + 1,
    };
    await writePickerLaunchRecords(fresh);

    await clearPickerLaunchContext(context);

    expect(storedRecord()).toMatchObject({
      ...fresh,
      launchPending: true,
      restorePending: true,
    });
  });
});

describe('readPickerLaunchContext caching', () => {
  it('shares one in-flight SecureStore read across concurrent callers', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    vi.mocked(SecureStore.getItemAsync).mockClear();

    const [first, second] = await Promise.all([
      readPickerLaunchContext(),
      readPickerLaunchContext(),
    ]);

    expect(first).toEqual(context);
    expect(second).toEqual(context);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(1);
  });

  it('serves a cached read within the TTL without touching SecureStore', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    vi.mocked(SecureStore.getItemAsync).mockClear();

    expect(await readPickerLaunchContext()).toEqual(context);
    expect(await readPickerLaunchContext()).toEqual(context);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(1);
  });

  it('rereads once the cache TTL has expired', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
      vi.mocked(SecureStore.getItemAsync).mockClear();

      expect(await readPickerLaunchContext()).toEqual(context);
      nowSpy.mockReturnValue(1_700_000_000_000 + PICKER_LAUNCH_CONTEXT_READ_CACHE_TTL_MS + 1);
      expect(await readPickerLaunchContext()).toEqual(context);
      expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not cache a failed SecureStore read as an absence', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    vi.mocked(SecureStore.getItemAsync)
      .mockClear()
      .mockRejectedValueOnce(new Error('keychain unavailable'));

    expect(await readPickerLaunchContext()).toBeNull();
    expect(await readPickerLaunchContext()).toEqual(context);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(2);
  });

  it('invalidates a cached read when a mutation is scheduled and waits for the save chain', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    expect(await readPickerLaunchContext()).toEqual(context);
    vi.mocked(SecureStore.getItemAsync).mockClear();

    const { promise: writeStarted, resolve: markWrite } = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (key, value) => {
      markWrite(undefined);
      await gate.promise;
      store.set(key, value);
    });
    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    const writing = writePickerLaunchRecords(fresh);
    await writeStarted;

    let readSettled = false;
    const reading = (async () => {
      try {
        return await readPickerLaunchContext();
      } finally {
        readSettled = true;
      }
    })();
    await settle();
    expect(readSettled).toBe(false);
    expect(vi.mocked(SecureStore.getItemAsync)).not.toHaveBeenCalled();

    gate.resolve(undefined);
    await writing;
    expect(await reading).toEqual(fresh);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(1);
  });

  it('invalidates a cached read when a canonical mutation fails', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    expect(await readPickerLaunchContext()).toEqual(context);
    vi.mocked(SecureStore.getItemAsync).mockClear();
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('write failed'));

    await expect(writePickerLaunchRecords(context)).rejects.toThrow('write failed');
    expect(await readPickerLaunchContext()).toEqual(context);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(1);
  });

  it('does not serve a cache populated while a failing mutation was in flight', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    const fresh: PickerLaunchContext = {
      ...context,
      launchedAt: context.launchedAt + 1,
    };
    let concurrentRead = Promise.resolve<PickerLaunchContext | null>(null);
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(() => {
      // The mutation has started but has not yet registered its chain tail, so
      // this read can publish the old snapshot while the write is in flight.
      concurrentRead = readPickerLaunchContext();
      return Promise.reject(new Error('write failed'));
    });

    await expect(writePickerLaunchRecords(fresh)).rejects.toThrow('write failed');
    expect(await concurrentRead).toEqual(context);

    // The failed mutation's settlement invalidated the cache populated during
    // the write, so the post-failure read sees the newer stored value.
    store.set(
      PICKER_LAUNCH_CONTEXT_KEY,
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
    expect(await readPickerLaunchContext()).toEqual(fresh);
  });

  it('does not serve a pre-mutation snapshot after a partially applied failed mutation', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    const fresh: PickerLaunchContext = {
      ...context,
      launchedAt: context.launchedAt + 1,
    };
    const { promise: readStarted, resolve: markRead } = Promise.withResolvers<undefined>();
    const readGate = Promise.withResolvers<string>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => {
      markRead(undefined);
      return readGate.promise;
    });
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(() => {
      store.set(
        PICKER_LAUNCH_CONTEXT_KEY,
        JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
      );
      return Promise.reject(new Error('write failed'));
    });

    const pendingRead = readPickerLaunchContext();
    await readStarted;
    await expect(writePickerLaunchRecords(fresh)).rejects.toThrow('write failed');
    readGate.resolve(JSON.stringify(pendingRecord));

    expect(await pendingRead).toEqual(fresh);
  });

  it('does not publish an older in-flight read after a newer write settled', async () => {
    const oldRaw = JSON.stringify(pendingRecord);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, oldRaw);
    const { promise: readStarted, resolve: markRead } = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      markRead(undefined);
      await gate.promise;
      return oldRaw;
    });

    const pendingRead = readPickerLaunchContext();
    await readStarted;
    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    await writePickerLaunchRecords(fresh);
    gate.resolve(undefined);

    expect(await pendingRead).toEqual(fresh);
  });

  it('fences both cached and in-flight reads by auth epoch', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    expect(await readPickerLaunchContext()).toEqual(context);
    vi.mocked(SecureStore.getItemAsync).mockClear();
    bumpAuthEpoch();

    expect(await readPickerLaunchContext()).toEqual(context);
    expect(vi.mocked(SecureStore.getItemAsync)).toHaveBeenCalledTimes(1);

    _resetPickerLaunchContextReadCacheForTests();
    const oldRaw = JSON.stringify(pendingRecord);
    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    const { promise: readStarted, resolve: markRead } = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      markRead(undefined);
      await gate.promise;
      return oldRaw;
    });
    const pendingRead = readPickerLaunchContext();
    await readStarted;
    store.set(
      PICKER_LAUNCH_CONTEXT_KEY,
      JSON.stringify({ ...fresh, launchPending: true, restorePending: false })
    );
    bumpAuthEpoch();
    gate.resolve(undefined);

    expect(await pendingRead).toEqual(fresh);
  });

  it('never exposes an earlier account cache after sign-out', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    expect(await readPickerLaunchContext()).toEqual(context);

    setSignOutActive(true);
    store.clear();
    setSignOutActive(false);

    expect(await readPickerLaunchContext()).toBeNull();
  });
});

describe('consumePickerRestoreRecord', () => {
  it('does not delete anything when no restore record is stored', async () => {
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
  });

  it('does not delete anything when reading the canonical record fails', async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('read failed'));

    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('does not delete anything when reading the legacy restore record fails', async () => {
    vi.mocked(SecureStore.getItemAsync)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('read failed'));

    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('consumes a legacy restore record once and deletes the legacy key in the background', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();

    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
  });

  it('defaults a pre-organization legacy restore record to unscoped', async () => {
    store.set(
      PICKER_RESTORE_RECORD_KEY,
      JSON.stringify({
        userId: 'user-1',
        surface: 'agent-new',
        sessionId: null,
        launchedAt: 1_700_000_000_000,
      })
    );

    expect(await consumePickerRestoreRecord()).toEqual({ ...context, surface: 'agent-new' });
    await settle();
  });

  it('returns the pending legacy context instead of a stale pre-upgrade canonical context', async () => {
    const stale: PickerLaunchContext = {
      ...context,
      sessionId: 'stale-session',
      launchedAt: context.launchedAt - 1,
    };
    const newer: PickerLaunchContext = { ...context, sessionId: 'new-session' };
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(stale));
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(newer));

    expect(await consumePickerRestoreRecord()).toEqual(newer);
    await settle();

    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(storedRecord()).toEqual({ ...newer, launchPending: true, restorePending: false });
    expect(await consumePickerRestoreRecord()).toBeNull();
  });

  it('returns the newer pre-upgrade canonical context when the legacy copy is stale', async () => {
    const stale: PickerLaunchContext = {
      ...context,
      sessionId: 'stale-session',
      launchedAt: context.launchedAt - 1,
    };
    const newer: PickerLaunchContext = { ...context, sessionId: 'new-session' };
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(newer));
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(stale));

    expect(await consumePickerRestoreRecord()).toEqual(newer);
    await settle();

    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(storedRecord()).toEqual({ ...newer, launchPending: true, restorePending: false });
    expect(await consumePickerRestoreRecord()).toBeNull();
  });

  it('does not consume a stale legacy restore key beside a canonical record that already restored', async () => {
    await writePickerLaunchRecords(context);
    await clearPickerRestoreRecord();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));

    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('returns a stored canonical record without waiting for the background retirement', async () => {
    await writePickerLaunchRecords(context);
    vi.mocked(SecureStore.setItemAsync).mockClear();
    let finishRetirement: () => void = () => {
      // Replaced by the write mock below.
    };
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
      (_key: string, _value: string) =>
        new Promise<void>(resolve => {
          finishRetirement = () => {
            store.set(
              PICKER_LAUNCH_CONTEXT_KEY,
              JSON.stringify({ ...pendingRecord, restorePending: false })
            );
            resolve();
          };
        })
    );

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);

    finishRetirement();
    await settle();
    expect(storedRecord()).toMatchObject({ launchPending: true, restorePending: false });
    expect(await readPickerLaunchContext()).toEqual(context);
  });

  it('retires the canonical restore flag while keeping launch recovery pending', async () => {
    await writePickerLaunchRecords(context);

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();

    expect(storedRecord()).toMatchObject({ launchPending: true, restorePending: false });
    expect(await readPickerLaunchContext()).toEqual(context);
  });

  it('orders a later launch write behind a pending legacy delete', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    let finishDelete: () => void = () => {
      // Replaced by the delete mock below.
    };
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishDelete = () => {
            store.delete(PICKER_RESTORE_RECORD_KEY);
            resolve();
          };
        })
    );

    expect(await consumePickerRestoreRecord()).toEqual(context);

    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    const pendingWrite = writePickerLaunchRecords(fresh);
    await settle();
    // The write must wait: otherwise the delayed delete lands after it.
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();

    finishDelete();
    await pendingWrite;
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
  });

  it('orders a later launch write behind a pending canonical retirement', async () => {
    await writePickerLaunchRecords(context);
    vi.mocked(SecureStore.setItemAsync).mockClear();
    let releaseRetirement: () => void = () => {
      // Replaced by the write mock below.
    };
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
      async (key: string, value: string) => {
        await new Promise<void>(resolve => {
          releaseRetirement = resolve;
        });
        store.set(key, value);
      }
    );

    expect(await consumePickerRestoreRecord()).toEqual(context);
    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    const pendingWrite = writePickerLaunchRecords(fresh);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);

    releaseRetirement();
    await pendingWrite;
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
  });

  it('retires a canonical record that was replaced while the consume read was in flight without touching the newer launch', async () => {
    const oldRaw = JSON.stringify(pendingRecord);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, oldRaw);
    let releaseRead: () => void = () => {
      // Replaced by the read mock below.
    };
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      return oldRaw;
    });

    const pendingConsume = consumePickerRestoreRecord();
    const fresh: PickerLaunchContext = { ...context, launchedAt: context.launchedAt + 1 };
    await writePickerLaunchRecords(fresh);
    releaseRead();
    expect(await pendingConsume).toEqual(context);
    await settle();

    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(
      JSON.stringify({ ...fresh, launchPending: true, restorePending: true })
    );
  });

  it('retires a malformed legacy stored record in the background', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, '{not-json');

    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('swallows a delete failure so restore navigation is never disrupted', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
  });

  it('does not write the consumed record back after an auth-epoch change fences the restore retirement', async () => {
    const oldRaw = JSON.stringify(pendingRecord);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, oldRaw);
    let releaseRead: () => void = () => {
      // Replaced by the read mock below.
    };
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      return oldRaw;
    });

    const pendingConsume = consumePickerRestoreRecord();
    bumpAuthEpoch();
    await deleteAccountMetadata(PICKER_LAUNCH_CONTEXT_KEY);
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);

    releaseRead();
    expect(await pendingConsume).toEqual(context);
    await settle();

    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('skips a queued restore-flag retirement once sign-out starts', async () => {
    await writePickerLaunchRecords(context);
    vi.mocked(SecureStore.setItemAsync).mockClear();
    const { promise: writeStarted, resolve: markWrite } = Promise.withResolvers<undefined>();
    let releaseBlockingWrite: () => void = () => {
      // Replaced by the write mock below.
    };
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
      async (key: string, value: string) => {
        markWrite(undefined);
        await new Promise<void>(resolve => {
          releaseBlockingWrite = resolve;
        });
        store.set(key, value);
      }
    );

    const pendingBlockingWrite = writePickerLaunchRecords({
      ...context,
      launchedAt: context.launchedAt + 1,
    });
    await writeStarted;
    const pendingClear = clearPickerRestoreRecord();
    setSignOutActive(true);
    const pendingDelete = deleteAccountMetadata(PICKER_LAUNCH_CONTEXT_KEY);

    releaseBlockingWrite();
    await pendingBlockingWrite;
    await pendingClear;
    await pendingDelete;

    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('serializes the canonical record through the sign-out delete chain', async () => {
    await writePickerLaunchRecords(context);
    await settle();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    const { promise: writeStarted, resolve: markWrite } = Promise.withResolvers<undefined>();
    let releaseFlagWrite: () => void = () => {
      // Replaced by the write mock below.
    };
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(
      async (key: string, value: string) => {
        markWrite(undefined);
        await new Promise<void>(resolve => {
          releaseFlagWrite = resolve;
        });
        store.set(key, value);
      }
    );

    const pendingClear = clearPickerRestoreRecord();
    await writeStarted;
    const pendingDelete = deleteAccountMetadata(PICKER_LAUNCH_CONTEXT_KEY);
    await Promise.resolve();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();

    releaseFlagWrite();
    await pendingClear;
    await pendingDelete;
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_LAUNCH_CONTEXT_KEY);
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('does not repopulate the record while sign-out is active', async () => {
    setSignOutActive(true);

    await writePickerLaunchRecords(context);

    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('fences a queued clear by the auth epoch captured when it was called', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async () => {
      await gate.promise;
    });

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    const clearing = clearPickerRestoreRecord(context);
    await settle();
    bumpAuthEpoch();
    gate.resolve(undefined);
    await clearing;
    await settle();

    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(pendingRecord));
  });

  it('fences a queued mark by the auth epoch captured when it was called', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    const gate = Promise.withResolvers<undefined>();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      await gate.promise;
    });

    expect(await consumePickerRestoreRecord()).toEqual(context);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(pendingRecord));
    expect(await consumePickerRestoreRecord()).toEqual(context);
    bumpAuthEpoch();
    gate.resolve(undefined);
    await settle();

    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(pendingRecord));
  });
});
