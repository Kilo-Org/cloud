import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearPickerLaunchContext,
  clearPickerRestoreRecord,
  consumePickerRestoreRecord,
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

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
});

describe('picker launch context', () => {
  it('round-trips the picture surface so Android recovery can match it', async () => {
    await writePickerLaunchRecords(context);
    expect(await readPickerLaunchContext()).toEqual(context);

    await clearPickerLaunchContext();
    expect(await readPickerLaunchContext()).toBeNull();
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

    expect(await readPickerLaunchContext()).toMatchObject({ organizationId: null });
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

  it('writes both launch records from one serialized value and starts both writes together', async () => {
    let release: () => void = () => {
      // Replaced by the gate executor below.
    };
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const write = async (key: string, value: string) => {
      await gate;
      store.set(key, value);
    };
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(write).mockImplementationOnce(write);

    const pending = writePickerLaunchRecords(context);

    // Both writes are in flight before either has settled.
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledWith(
      PICKER_LAUNCH_CONTEXT_KEY,
      JSON.stringify(context)
    );
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledWith(
      PICKER_RESTORE_RECORD_KEY,
      JSON.stringify(context)
    );

    release();
    await pending;
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(JSON.stringify(context));
    expect(store.get(PICKER_RESTORE_RECORD_KEY)).toBe(JSON.stringify(context));
  });

  it('waits for both writes to settle before rethrowing the first failure', async () => {
    const firstError = new Error('store write failed');
    let rejectFirst: (error: Error) => void = () => {
      // Replaced by the write mock below.
    };
    let resolveSecond: () => void = () => {
      // Replaced by the write mock below.
    };
    vi.mocked(SecureStore.setItemAsync)
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            resolveSecond = resolve;
          })
      );

    let outcome: 'pending' | 'resolved' | 'rejected' = 'pending';
    const observed = (async () => {
      try {
        await writePickerLaunchRecords(context);
        outcome = 'resolved';
        return null;
      } catch (error) {
        outcome = 'rejected';
        return error;
      }
    })();

    rejectFirst(firstError);
    await settle();
    // The second write is still in flight, so the failure must not escape yet.
    expect(outcome).toBe('pending');

    resolveSecond();
    expect(await observed).toBe(firstError);
  });

  it('rethrows when only the second write rejects', async () => {
    const secondError = new Error('restore record write failed');
    vi.mocked(SecureStore.setItemAsync)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(secondError);

    await expect(writePickerLaunchRecords(context)).rejects.toBe(secondError);
  });

  it('keeps the composer record apart from the launch context', async () => {
    const scoped: PickerLaunchContext = { ...context, organizationId: 'org_123' };
    await writePickerLaunchRecords(scoped);

    // Consuming the result leaves the record: a start still has the composer
    // to reopen when the picker never came back to it.
    await clearPickerLaunchContext();
    expect(await readPickerLaunchContext()).toBeNull();
    expect(await consumePickerRestoreRecord()).toEqual(scoped);
    await settle();

    await writePickerLaunchRecords(scoped);
    await clearPickerRestoreRecord();
    expect(await readPickerLaunchContext()).toEqual(scoped);
  });
});

describe('consumePickerRestoreRecord', () => {
  it('does not delete anything when no restore record is stored', async () => {
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('does not delete anything when reading the restore record fails', async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('read failed'));

    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('returns a stored record without waiting for the background delete', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    let finishDelete: () => void = () => {
      // Replaced by the delete mock below.
    };
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishDelete = resolve;
        })
    );

    expect(await consumePickerRestoreRecord()).toEqual(context);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);

    // Release the background delete so later tests do not inherit it.
    finishDelete();
    await settle();
  });

  it('orders a later launch write behind a pending background delete', async () => {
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
    // The write must wait: otherwise the delayed delete lands after it and
    // erases the fresh restore record.
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();

    finishDelete();
    await pendingWrite;
    expect(store.get(PICKER_RESTORE_RECORD_KEY)).toBe(JSON.stringify(fresh));
  });

  it('retires a malformed stored record in the background', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, '{not-json');

    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
  });

  it('swallows a delete failure so restore navigation is never disrupted', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));

    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
  });
});
