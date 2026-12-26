/* eslint-disable max-lines -- one in-memory SecureStore harness covers launch, legacy migration, and restore eligibility interleavings. */
import * as SecureStore from 'expo-secure-store';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteAccountMetadata } from '@/lib/auth/account-metadata-write';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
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
const scoped: PickerLaunchContext = { ...context, organizationId: 'org_123' };
const pending = (value: PickerLaunchContext = context) =>
  JSON.stringify({ ...value, restorePending: true });
const consumed = (value: PickerLaunchContext = context) =>
  JSON.stringify({ ...value, restorePending: false });
const legacyContext = (surface: string) =>
  JSON.stringify({ userId: 'user-1', surface, sessionId: null, launchedAt: 1_700_000_000_000 });

async function settle(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let finish: () => void = () => {
    // Replaced by the executor below.
  };
  const promise = new Promise<void>(resolve => {
    finish = resolve;
  });
  return { promise, resolve: finish };
}
beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
});

describe('picker launch context', () => {
  it('round-trips the launch context, organization scope, and clears it', async () => {
    await writePickerLaunchRecords(context);
    expect(await readPickerLaunchContext()).toEqual(context);
    await clearPickerLaunchContext();
    expect(await readPickerLaunchContext()).toBeNull();
    await writePickerLaunchRecords(scoped);
    expect(await readPickerLaunchContext()).toMatchObject({ organizationId: 'org_123' });
  });

  it('defaults a pre-organization record to unscoped and rejects unknown surfaces', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, legacyContext('agent-new'));
    expect(await readPickerLaunchContext()).toMatchObject({ organizationId: null });
    store.set(PICKER_LAUNCH_CONTEXT_KEY, legacyContext('agent-unknown'));
    expect(await readPickerLaunchContext()).toBeNull();
  });

  it('writes one canonical record and never duplicates the context', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    await writePickerLaunchRecords(context);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledWith(
      PICKER_LAUNCH_CONTEXT_KEY,
      pending()
    );
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending());
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
  });

  it('best-effort cleans legacy without blocking and fails when the canonical write rejects', async () => {
    const gate = deferred();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(() => gate.promise);
    await writePickerLaunchRecords(context);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending());
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    gate.resolve();
    await settle();
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));
    await expect(writePickerLaunchRecords(context)).resolves.toBeUndefined();
    vi.mocked(SecureStore.setItemAsync).mockClear();
    vi.mocked(SecureStore.deleteItemAsync).mockClear();
    const writeError = new Error('canonical write failed');
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(writeError);
    await expect(writePickerLaunchRecords(context)).rejects.toBe(writeError);
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
  });

  it('keeps the launch context readable after consuming or clearing restore eligibility', async () => {
    await writePickerLaunchRecords(scoped);
    expect(await consumePickerRestoreRecord()).toEqual(scoped);
    await settle();
    expect(await readPickerLaunchContext()).toEqual(scoped);
    expect(JSON.parse(store.get(PICKER_LAUNCH_CONTEXT_KEY) ?? '')).toMatchObject({
      restorePending: false,
    });
    expect(await consumePickerRestoreRecord()).toBeNull();
    await writePickerLaunchRecords(scoped);
    store.set(PICKER_RESTORE_RECORD_KEY, pending());
    await clearPickerRestoreRecord();
    expect(await readPickerLaunchContext()).toEqual(scoped);
    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('removes both records idempotently even when one delete fails', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    store.set(PICKER_RESTORE_RECORD_KEY, pending());
    const deleteError = new Error('canonical delete failed');
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation((key: string) => {
      if (key === PICKER_LAUNCH_CONTEXT_KEY) {
        return Promise.reject(deleteError);
      }
      store.delete(key);
      return Promise.resolve();
    });
    await expect(clearPickerLaunchContext()).rejects.toBe(deleteError);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_LAUNCH_CONTEXT_KEY);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation((key: string) => {
      store.delete(key);
      return Promise.resolve();
    });
    await expect(clearPickerLaunchContext()).resolves.toBeUndefined();
  });

  it('leaves a newer launch pending when a late clear belongs to the older launch', async () => {
    await writePickerLaunchRecords(context);
    const fresh = { ...context, sessionId: 'session-2', launchedAt: context.launchedAt + 1 };
    await writePickerLaunchRecords(fresh);

    await clearPickerRestoreRecord(context);

    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending(fresh));
    expect(await consumePickerRestoreRecord()).toEqual(fresh);
    await settle();
  });

  it('orders a concurrent launch write behind an in-flight clear', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (_key, value) => {
      await gate.promise;
      store.set(PICKER_LAUNCH_CONTEXT_KEY, value);
    });
    const clearing = clearPickerRestoreRecord(context);
    await settle();
    const fresh = { ...context, sessionId: 'session-2', launchedAt: context.launchedAt + 1 };
    const writing = writePickerLaunchRecords(fresh);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    gate.resolve();
    await Promise.all([clearing, writing]);
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending(fresh));
  });
});
describe('legacy fallback', () => {
  it('reads and consumes a legacy restore record when no canonical record exists', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    expect(await readPickerLaunchContext()).toEqual(context);
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
  });

  it('validates the legacy record and prefers a malformed canonical record over fallback', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, legacyContext('agent-new'));
    expect(await readPickerLaunchContext()).toMatchObject({ organizationId: null });
    store.set(PICKER_RESTORE_RECORD_KEY, legacyContext('agent-unknown'));
    expect(await readPickerLaunchContext()).toBeNull();
    store.set(PICKER_LAUNCH_CONTEXT_KEY, '{not-json');
    store.set(PICKER_RESTORE_RECORD_KEY, pending());
    expect(await readPickerLaunchContext()).toBeNull();
  });

  it('infers pre-upgrade restore eligibility from the legacy restore copy', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(context));
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    expect(await readPickerLaunchContext()).toEqual(context);
    vi.clearAllMocks();
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(consumed());
  });

  it('returns the pending legacy context instead of a stale canonical context', async () => {
    const stale = { ...context, sessionId: 'stale-session', launchedAt: context.launchedAt - 1 };
    const newer = { ...context, sessionId: 'new-session' };
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(stale));
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(newer));

    expect(await consumePickerRestoreRecord()).toEqual(newer);
    await settle();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(consumed(newer));
    expect(await consumePickerRestoreRecord()).toBeNull();
  });

  it('returns the newer canonical context when the legacy copy is stale', async () => {
    const stale = { ...context, sessionId: 'stale-session', launchedAt: context.launchedAt - 1 };
    const newer = { ...context, sessionId: 'new-session' };
    store.set(PICKER_LAUNCH_CONTEXT_KEY, JSON.stringify(newer));
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(stale));

    expect(await consumePickerRestoreRecord()).toEqual(newer);
    await settle();
    expect(store.has(PICKER_RESTORE_RECORD_KEY)).toBe(false);
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(consumed(newer));
    expect(await consumePickerRestoreRecord()).toBeNull();
  });
});
describe('consumePickerRestoreRecord', () => {
  it('ignores missing and unreadable records and retires malformed ones in the background', async () => {
    expect(await consumePickerRestoreRecord()).toBeNull();
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('read failed'));
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    store.set(PICKER_RESTORE_RECORD_KEY, '{not-json');
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, '{not-json');
    expect(await consumePickerRestoreRecord()).toBeNull();
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_LAUNCH_CONTEXT_KEY);
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('swallows background delete and mark failures', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('mark failed'));
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledWith(
      PICKER_LAUNCH_CONTEXT_KEY,
      consumed()
    );
  });

  it('reports a canonical launch once and clears only restore eligibility', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (_key, value) => {
      await gate.promise;
      store.set(PICKER_LAUNCH_CONTEXT_KEY, value);
    });
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(vi.mocked(SecureStore.deleteItemAsync)).not.toHaveBeenCalled();
    gate.resolve();
    await settle();
    expect(await consumePickerRestoreRecord()).toBeNull();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(consumed());
  });

  it('orders a later launch write behind a pending background mark', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(() => gate.promise);
    expect(await consumePickerRestoreRecord()).toEqual(context);
    const fresh = { ...context, launchedAt: context.launchedAt + 1 };
    const pendingWrite = writePickerLaunchRecords(fresh);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).toHaveBeenCalledTimes(1);
    gate.resolve();
    await pendingWrite;
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending(fresh));
  });

  it('does not downgrade a newer launch written while a background mark is pending', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    const originalGet = vi.mocked(SecureStore.getItemAsync).getMockImplementation();
    const fresh = { ...context, launchedAt: context.launchedAt + 1 };
    const freshRecord = pending(fresh);
    let getCalls = 0;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
      getCalls += 1;
      if (getCalls === 2) {
        await gate.promise;
      }
      return store.get(key) ?? null;
    });
    try {
      expect(await consumePickerRestoreRecord()).toEqual(context);
      await settle();
      store.set(PICKER_LAUNCH_CONTEXT_KEY, freshRecord);
      gate.resolve();
      await settle();
      expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(freshRecord);
    } finally {
      if (originalGet) {
        vi.mocked(SecureStore.getItemAsync).mockImplementation(originalGet);
      }
    }
  });

  it('returns a legacy record without waiting and orders later writes behind its delete', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    const gate = deferred();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      await gate.promise;
      store.delete(PICKER_RESTORE_RECORD_KEY);
    });
    expect(await consumePickerRestoreRecord()).toEqual(context);
    expect(vi.mocked(SecureStore.deleteItemAsync)).toHaveBeenCalledWith(PICKER_RESTORE_RECORD_KEY);
    const fresh = { ...context, launchedAt: context.launchedAt + 1 };
    const pendingWrite = writePickerLaunchRecords(fresh);
    await settle();
    expect(vi.mocked(SecureStore.setItemAsync)).not.toHaveBeenCalled();
    gate.resolve();
    await pendingWrite;
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending(fresh));
  });

  it('does not resurrect a consumed context after sign-out clears the launch key', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async (_key, value) => {
      await gate.promise;
      store.set(PICKER_LAUNCH_CONTEXT_KEY, value);
    });
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    bumpAuthEpoch();
    const deletion = deleteAccountMetadata(PICKER_LAUNCH_CONTEXT_KEY);
    gate.resolve();
    await deletion;
    await settle();
    expect(store.has(PICKER_LAUNCH_CONTEXT_KEY)).toBe(false);
  });

  it('fences a queued clear by the auth epoch captured when it was called', async () => {
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    const gate = deferred();
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async () => {
      await gate.promise;
    });
    expect(await consumePickerRestoreRecord()).toEqual(context);
    await settle();
    const clearing = clearPickerRestoreRecord(context);
    await settle();
    bumpAuthEpoch();
    gate.resolve();
    await clearing;
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending());
  });

  it('fences a queued mark by the auth epoch captured when it was called', async () => {
    store.set(PICKER_RESTORE_RECORD_KEY, JSON.stringify(context));
    const gate = deferred();
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(async () => {
      await gate.promise;
    });
    expect(await consumePickerRestoreRecord()).toEqual(context);
    store.set(PICKER_LAUNCH_CONTEXT_KEY, pending());
    expect(await consumePickerRestoreRecord()).toEqual(context);
    bumpAuthEpoch();
    gate.resolve();
    await settle();
    expect(store.get(PICKER_LAUNCH_CONTEXT_KEY)).toBe(pending());
  });
});
