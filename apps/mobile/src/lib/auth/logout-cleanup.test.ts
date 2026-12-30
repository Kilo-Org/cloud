/* eslint-disable max-lines -- one cohesive logout-cleanup suite: the record store and the account/org-switch activity unregister share the SecureStore and delivery mocks */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();

/* eslint-disable import/first */
// vi.mock is hoisted by Vitest before the real import resolves.
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn((key: string, value: string) => {
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn((key: string) => {
    store.delete(key);
  }),
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));

const trpcMock = vi.hoisted(() => ({
  unregisterPushToken: { mutate: vi.fn() },
  unregisterActivityToken: { mutate: vi.fn() },
  lookupDeliveryRegistrations: { query: vi.fn() },
}));

const deliveryMock = vi.hoisted(() => ({
  registerTokens: vi.fn(),
  unregisterTokens: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: { user: trpcMock },
}));

vi.mock('@/lib/glanceable/sink-registry', () => ({
  getGlanceableDelivery: () => deliveryMock,
}));

// Reconciliation reads the device push token; the mock keeps the native notification chain out.
vi.mock('@/lib/notifications', () => ({
  emitNotificationTokenUpdated: vi.fn(),
  getDevicePushTokenOutcome: vi.fn(),
}));

// The cleanup reads the cached user id from the read cache, which calls the
// encrypted-kv module; the mock keeps the native SQLCipher chain out of this
// node suite.
vi.mock('@/lib/persist/encrypted-kv', () => ({
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clearScope: vi.fn(),
  clearScopePrefix: vi.fn(),
}));

import * as Sentry from '@sentry/react-native';
import * as SecureStore from 'expo-secure-store';

import {
  chainLogoutCleanupRecords,
  hasLogoutCleanupObligation,
  invalidateLogoutCleanupStoreCache,
  type LogoutCleanupRecord,
  readLogoutCleanupRecords,
  readLogoutCleanupStore,
  unregisterActivityTokensAndTombstone,
  writeLogoutCleanupRecords,
} from '@/lib/auth/logout-cleanup';
import { forgetUnreadableStoreReports } from '@/lib/auth/unreadable-store-report';
import {
  attemptLogoutReconciliation,
  hasPendingActivityUnregister,
  resetLogoutReconciliationForTests,
} from '@/lib/auth/logout-reconciliation';
import { queryClient } from '@/lib/query-client';
import { LOGOUT_CLEANUP_TOMBSTONE_KEY } from '@/lib/storage-keys';
/* eslint-enable import/first */

const GET_ME_QUERY_KEY: readonly unknown[] = [['user', 'getMe'], { type: 'query' }];

/** Records written by these tests are fresh, so reconciliation processes them. */
const RECENT_FAILED_AT = Date.now();

function seedUser(userId: string | null): void {
  if (userId === null) {
    queryClient.removeQueries({ queryKey: GET_ME_QUERY_KEY });
  } else {
    queryClient.setQueryData(GET_ME_QUERY_KEY, { id: userId });
  }
}

function makeRecord(overrides: Partial<LogoutCleanupRecord> = {}): LogoutCleanupRecord {
  return {
    userId: 'u1',
    pushTokens: [],
    pushLookupPending: false,
    activityTokens: [],
    activityRegistrations: [],
    failedAt: RECENT_FAILED_AT,
    ...overrides,
  };
}

function seedRecords(records: LogoutCleanupRecord[]): void {
  store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify({ version: 3, records }));
}

async function storedRecordFor(owner: string | null): Promise<LogoutCleanupRecord | undefined> {
  const records = await readLogoutCleanupRecords();
  return records.find(record => record.userId === owner);
}

// The store reports are claimed per process, so every case starts unclaimed.
beforeEach(() => {
  forgetUnreadableStoreReports();
  invalidateLogoutCleanupStoreCache();
});

describe('readLogoutCleanupStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    forgetUnreadableStoreReports();
    invalidateLogoutCleanupStoreCache();
  });

  it('reads nothing stored as an empty record list', async () => {
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'records', records: [] });
  });

  it('reads a failed keychain read as unreadable', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    vi.mocked(getItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));

    // The read failed, so this build knows nothing about what the store holds.
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unreadable' });
  });

  it('files no store-state report for a failed read', async () => {
    const { captureException } = await import('@sentry/react-native');
    const { getItemAsync } = await import('expo-secure-store');
    vi.mocked(getItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));

    await readLogoutCleanupStore();

    // The secure-store read path reports the failure at warning level, and a
    // locked device is not filed at all.
    expect(captureException).not.toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'read_logout_cleanup_store' }),
      })
    );
  });

  it('reads a payload of an unknown version as unsupported', async () => {
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify({ version: 4, records: [] }));

    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unsupported' });
  });

  it('reads valid JSON of neither known shape as unsupported', async () => {
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify({ pending: [] }));

    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unsupported' });
  });

  it('reads invalid JSON as corrupt', async () => {
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');

    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'corrupt' });
  });

  it('serves repeated read-only checks from one keychain read within the TTL', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);

    const first = await readLogoutCleanupStore();
    const second = await readLogoutCleanupStore();
    const records = await readLogoutCleanupRecords();

    expect(second).toEqual(first);
    expect(records).toEqual([makeRecord({ activityTokens: ['activity-1'] })]);
    expect(getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight keychain read across concurrent checks', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    const gate = Promise.withResolvers<string | null>();
    vi.mocked(getItemAsync).mockImplementationOnce(() => gate.promise);

    const first = readLogoutCleanupStore();
    const second = readLogoutCleanupStore();
    gate.resolve(store.get(LOGOUT_CLEANUP_TOMBSTONE_KEY) ?? null);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: 'records', records: [makeRecord({ activityTokens: ['activity-1'] })] },
      { status: 'records', records: [makeRecord({ activityTokens: ['activity-1'] })] },
    ]);
    expect(getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('reads the keychain again after the cache TTL expires', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { getItemAsync } = await import('expo-secure-store');
      seedRecords([makeRecord()]);

      await readLogoutCleanupStore();
      await readLogoutCleanupStore();
      expect(getItemAsync).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(5_001);
      await readLogoutCleanupStore();

      expect(getItemAsync).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates cached records before and after writes and deletes', async () => {
    const { getItemAsync, setItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    await readLogoutCleanupStore();
    expect(getItemAsync).toHaveBeenCalledTimes(1);

    await writeLogoutCleanupRecords([makeRecord({ activityTokens: ['activity-2'] })]);
    await expect(readLogoutCleanupStore()).resolves.toEqual({
      status: 'records',
      records: [makeRecord({ activityTokens: ['activity-2'] })],
    });
    expect(getItemAsync).toHaveBeenCalledTimes(2);

    await writeLogoutCleanupRecords([]);
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'records', records: [] });
    expect(getItemAsync).toHaveBeenCalledTimes(3);
    expect(setItemAsync).toHaveBeenCalledTimes(1);
  });

  it('does not serve stale cached records after a failed write', async () => {
    const { getItemAsync, setItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    await readLogoutCleanupStore();

    vi.mocked(setItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));
    await expect(
      writeLogoutCleanupRecords([makeRecord({ activityTokens: ['activity-2'] })])
    ).rejects.toThrow('keychain unavailable');

    await expect(readLogoutCleanupStore()).resolves.toEqual({
      status: 'records',
      records: [makeRecord({ activityTokens: ['activity-1'] })],
    });
    expect(getItemAsync).toHaveBeenCalledTimes(2);
  });

  it('does not cache corrupt or unsupported outcomes', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');

    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'corrupt' });
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'corrupt' });
    expect(getItemAsync).toHaveBeenCalledTimes(2);

    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify({ version: 4, records: [] }));
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unsupported' });
    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unsupported' });
    expect(getItemAsync).toHaveBeenCalledTimes(4);
  });

  it('does not cache a failed keychain read', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord()]);
    vi.mocked(getItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(readLogoutCleanupStore()).resolves.toEqual({ status: 'unreadable' });
    await expect(readLogoutCleanupStore()).resolves.toEqual({
      status: 'records',
      records: [makeRecord()],
    });
    expect(getItemAsync).toHaveBeenCalledTimes(2);
  });

  it('returns copied record arrays so caller mutation cannot alter cached state', async () => {
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    const first = await readLogoutCleanupStore();
    if (first.status !== 'records') {
      throw new Error('expected records');
    }
    first.records.length = 0;

    const records = await readLogoutCleanupRecords();
    records.push(makeRecord({ userId: 'u2' }));

    await expect(readLogoutCleanupStore()).resolves.toEqual({
      status: 'records',
      records: [makeRecord({ activityTokens: ['activity-1'] })],
    });
  });

  it('reads fresh records for read-modify-write transactions despite a cached read', async () => {
    const { getItemAsync } = await import('expo-secure-store');
    seedRecords([makeRecord({ activityTokens: ['activity-1'] })]);
    await readLogoutCleanupStore();
    expect(getItemAsync).toHaveBeenCalledTimes(1);

    await chainLogoutCleanupRecords(records => records);

    expect(getItemAsync).toHaveBeenCalledTimes(2);
  });
});

describe('logout cleanup records', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    invalidateLogoutCleanupStoreCache();
  });

  it.each([
    ['omits every required field', { deviceSessionId: 'session-1' }, []],
    [
      'has a wrong field type',
      { userId: 'u1', pushToken: null, needsPushUnregister: 'yes', failedAt: 1_700_000_000_000 },
      [],
    ],
    [
      'has a non-numeric failedAt',
      { userId: null, pushToken: null, needsPushUnregister: false, failedAt: 'soon' },
      [],
    ],
    [
      'has a null failedAt (JSON.stringify writes a non-finite number as null)',
      { userId: null, pushToken: null, needsPushUnregister: false, failedAt: Infinity },
      [],
    ],
    [
      'is a valid record of the previous shape',
      { userId: 'u1', pushToken: 'push-1', needsPushUnregister: true, failedAt: 1_700_000_000_000 },
      [
        {
          userId: 'u1',
          pushTokens: ['push-1'],
          pushLookupPending: false,
          activityTokens: [],
          activityRegistrations: [],
          failedAt: 1_700_000_000_000,
        },
      ],
    ],
    [
      'is a previous-shape record with an unknown identity',
      { userId: null, pushToken: null, needsPushUnregister: true, failedAt: 1_700_000_000_000 },
      [
        {
          userId: null,
          pushTokens: [],
          pushLookupPending: true,
          activityTokens: [],
          activityRegistrations: [],
          failedAt: 1_700_000_000_000,
        },
      ],
    ],
    [
      'is a previous-shape record with push and activity tokens',
      {
        userId: 'u1',
        pushToken: 'push-1',
        needsPushUnregister: true,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
        activityRegistrations: [],
        failedAt: 1_700_000_000_000,
      },
      [
        {
          userId: 'u1',
          pushTokens: ['push-1'],
          pushLookupPending: false,
          activityTokens: ['activity-1'],
          activityRegistrations: [],
          failedAt: 1_700_000_000_000,
        },
      ],
    ],
  ])('reads a persisted record list that %s', async (_label, persisted, expected) => {
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify(persisted));

    await expect(readLogoutCleanupRecords()).resolves.toEqual(expected);
  });

  it('derives the activity obligation from activityTokens when a stored v2 record has the retired flag false', async () => {
    store.set(
      LOGOUT_CLEANUP_TOMBSTONE_KEY,
      JSON.stringify({
        version: 2,
        records: [
          {
            userId: 'u1',
            pushTokens: [],
            pushLookupPending: false,
            needsActivityUnregister: false,
            activityTokens: ['activity-1'],
            activityRegistrations: [],
            failedAt: RECENT_FAILED_AT,
          },
        ],
      })
    );

    const records = await readLogoutCleanupRecords();

    expect(records).toEqual([makeRecord({ activityTokens: ['activity-1'] })]);
    expect(records.map(record => hasLogoutCleanupObligation(record))).toEqual([true]);
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it('drops an activity obligation when a stored v2 record has the retired flag true but no tokens', async () => {
    store.set(
      LOGOUT_CLEANUP_TOMBSTONE_KEY,
      JSON.stringify({
        version: 2,
        records: [
          {
            userId: 'u1',
            pushTokens: [],
            pushLookupPending: false,
            needsActivityUnregister: true,
            activityTokens: [],
            activityRegistrations: [],
            failedAt: RECENT_FAILED_AT,
          },
        ],
      })
    );

    const records = await readLogoutCleanupRecords();

    expect(records).toEqual([makeRecord()]);
    expect(records.map(record => hasLogoutCleanupObligation(record))).toEqual([false]);
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
    await writeLogoutCleanupRecords(records);
    expect(store.has(LOGOUT_CLEANUP_TOMBSTONE_KEY)).toBe(false);
  });

  it('writes the bumped store version so an older build does not drop the record', async () => {
    await writeLogoutCleanupRecords([makeRecord({ activityTokens: ['activity-1'] })]);

    const stored = store.get(LOGOUT_CLEANUP_TOMBSTONE_KEY);
    expect(stored === undefined ? null : JSON.parse(stored)).toMatchObject({
      version: 3,
      records: [{ userId: 'u1', activityTokens: ['activity-1'] }],
    });
  });

  it.each([
    {
      label: 'keeps the activity obligation of a legacy record whose retired flag is false',
      activityTokens: ['activity-1'],
      needsActivityUnregister: false,
      expectedObligation: true,
    },
    {
      label:
        'drops the activity obligation of a legacy record whose retired flag is true without tokens',
      activityTokens: [],
      needsActivityUnregister: true,
      expectedObligation: false,
    },
  ])('$label', async ({ activityTokens, needsActivityUnregister, expectedObligation }) => {
    store.set(
      LOGOUT_CLEANUP_TOMBSTONE_KEY,
      JSON.stringify({
        userId: 'u1',
        pushToken: null,
        needsPushUnregister: false,
        needsActivityUnregister,
        activityTokens,
        activityRegistrations: [],
        failedAt: RECENT_FAILED_AT,
      })
    );

    const records = await readLogoutCleanupRecords();

    expect(records).toEqual([makeRecord({ activityTokens })]);
    expect(records.map(record => hasLogoutCleanupObligation(record))).toEqual([expectedObligation]);
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(expectedObligation);
  });

  it('reads an unparseable stored payload as no pending records', async () => {
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');

    await expect(readLogoutCleanupRecords()).resolves.toEqual([]);
  });

  it('reports one unchanged unreadable payload once, however many reads follow', async () => {
    const { captureException } = await import('@sentry/react-native');
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');

    await readLogoutCleanupRecords();
    await readLogoutCleanupRecords();

    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: {
        'error.subsystem': 'auth',
        'error.operation': 'read_logout_cleanup_store',
        'logout.cleanup.store': 'corrupt',
      },
    });
  });

  it('reports a fresh unreadable payload after a write repaired the store', async () => {
    const { captureException } = await import('@sentry/react-native');
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');
    await readLogoutCleanupRecords();

    // A write drops the unreadable payload and resets the once-per-state report.
    await writeLogoutCleanupRecords([]);
    expect(store.has(LOGOUT_CLEANUP_TOMBSTONE_KEY)).toBe(false);
    await readLogoutCleanupRecords();
    expect(captureException).toHaveBeenCalledTimes(1);

    // A payload that becomes unreadable again is new information.
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'still-not-json');
    invalidateLogoutCleanupStoreCache();
    await readLogoutCleanupRecords();

    expect(captureException).toHaveBeenCalledTimes(2);
  });

  it('reports an unknown store version once, as its own state', async () => {
    const { captureException } = await import('@sentry/react-native');
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, 'not-json');
    await readLogoutCleanupRecords();
    store.set(LOGOUT_CLEANUP_TOMBSTONE_KEY, JSON.stringify({ version: 4, records: [] }));

    await readLogoutCleanupRecords();
    await readLogoutCleanupRecords();

    expect(captureException).toHaveBeenCalledTimes(2);
    expect(captureException).toHaveBeenLastCalledWith(expect.any(Error), {
      tags: {
        'error.subsystem': 'auth',
        'error.operation': 'read_logout_cleanup_store',
        'logout.cleanup.store': 'unsupported',
      },
    });
  });
});

describe('unregisterActivityTokensAndTombstone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLogoutReconciliationForTests();
    store.clear();
    invalidateLogoutCleanupStoreCache();
    seedUser('u1');
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: true, tokens: [] });
  });

  it('unregisters the activity tokens and writes no record on success', async () => {
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: true, tokens: ['a1', 'a2'] });

    await expect(unregisterActivityTokensAndTombstone()).resolves.toBeUndefined();

    expect(deliveryMock.unregisterTokens).toHaveBeenCalledTimes(1);
    expect(store.has(LOGOUT_CLEANUP_TOMBSTONE_KEY)).toBe(false);
  });

  it('forwards the cached retiring account to the delivery teardown', async () => {
    await unregisterActivityTokensAndTombstone();

    expect(deliveryMock.unregisterTokens).toHaveBeenCalledWith('scope', undefined, 'u1');
  });

  it('records the failed activity tokens when the unregister fails', async () => {
    deliveryMock.unregisterTokens.mockResolvedValue({
      ok: false,
      tokens: ['activity-token-1', 'activity-token-2'],
    });

    await unregisterActivityTokensAndTombstone();

    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      pushTokens: [],
      activityTokens: ['activity-token-1', 'activity-token-2'],
      activityRegistrations: [],
    });
  });

  it('resolves without an event when a locked device refuses the record write', async () => {
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: false, tokens: ['ended-token'] });
    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(
      new Error('User interaction is not allowed')
    );

    await expect(unregisterActivityTokensAndTombstone('activity')).resolves.toBeUndefined();

    // iOS refuses every keychain write until unlock: the pending record simply
    // stays for the next attempt, and the refusal is not an app defect.
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('retains scope delivery and records only the failed ended activity', async () => {
    const rows = new Set(['scope-token', 'ended-token']);
    deliveryMock.unregisterTokens.mockImplementation(async (lifetime: 'scope' | 'activity') => {
      await Promise.resolve();
      if (lifetime !== 'activity') {
        rows.delete('scope-token');
      }
      return { ok: false, tokens: ['ended-token'] };
    });

    await unregisterActivityTokensAndTombstone('activity');

    expect(rows).toEqual(new Set(['scope-token', 'ended-token']));
    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      activityTokens: ['ended-token'],
      activityRegistrations: [],
    });
  });

  it('leaves an existing pending push unregister of this account untouched on success', async () => {
    seedRecords([makeRecord({ userId: 'u1', pushTokens: ['push-1'] })]);
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: true, tokens: ['a1'] });

    await unregisterActivityTokensAndTombstone();

    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      pushTokens: ['push-1'],
    });
  });

  it('preserves this account’s pending push tokens and failed activity tokens', async () => {
    seedRecords([
      makeRecord({
        userId: 'u1',
        pushTokens: ['push-1', 'push-earlier'],
        activityTokens: ['earlier-activity', 'shared-activity'],
        activityRegistrations: [],
      }),
    ]);
    deliveryMock.unregisterTokens.mockResolvedValue({
      ok: false,
      tokens: ['shared-activity', 'new-activity'],
    });

    await unregisterActivityTokensAndTombstone();

    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      pushTokens: ['push-1', 'push-earlier'],
      activityTokens: ['earlier-activity', 'shared-activity', 'new-activity'],
      activityRegistrations: [],
    });
  });

  it('keeps the pending record of a different account unchanged', async () => {
    seedRecords([
      makeRecord({
        userId: 'u2',
        pushTokens: ['other-push'],
        activityTokens: ['other-activity'],
        activityRegistrations: [],
      }),
    ]);
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: false, tokens: ['current-activity'] });

    await unregisterActivityTokensAndTombstone();

    expect(await storedRecordFor('u2')).toMatchObject({
      userId: 'u2',
      pushTokens: ['other-push'],
      activityTokens: ['other-activity'],
      activityRegistrations: [],
    });
    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      pushTokens: [],
      activityTokens: ['current-activity'],
      activityRegistrations: [],
    });
  });

  it('waits for overlapping cleanup writes before allowing the registration guard to settle', async () => {
    const { setItemAsync } = await import('expo-secure-store');
    const writeGate = Promise.withResolvers<undefined>();
    let writing = false;
    vi.mocked(setItemAsync).mockImplementationOnce(async (key, value) => {
      writing = true;
      await writeGate.promise;
      store.set(key, value);
    });
    deliveryMock.unregisterTokens
      .mockResolvedValueOnce({ ok: false, tokens: ['first-activity'] })
      .mockResolvedValueOnce({ ok: false, tokens: ['second-activity'] });

    const first = unregisterActivityTokensAndTombstone();
    await vi.waitFor(() => {
      expect(writing).toBe(true);
    });
    const second = unregisterActivityTokensAndTombstone();
    let pending: boolean | undefined = undefined;
    const guard = (async () => {
      pending = await hasPendingActivityUnregister('u1');
    })();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    const pendingBeforeWrite = pending;
    writeGate.resolve(undefined);
    await Promise.all([first, second, guard]);

    expect(pendingBeforeWrite).toBeUndefined();
    expect(pending).toBe(true);
    expect(await storedRecordFor('u1')).toMatchObject({
      activityTokens: ['first-activity', 'second-activity'],
      activityRegistrations: [],
    });
  });

  it.each([
    { path: 'successful deletion', pushSucceeds: true, activityTokens: [] },
    { path: 'partial-success rewrite', pushSucceeds: false, activityTokens: ['earlier-activity'] },
  ])(
    'preserves later scope cleanup after reconciliation $path',
    async ({ pushSucceeds, activityTokens }) => {
      seedRecords([
        makeRecord({
          userId: 'u1',
          pushTokens: ['push-1'],
          activityTokens,
        }),
      ]);
      const pushStarted = Promise.withResolvers<undefined>();
      const pushGate = Promise.withResolvers<undefined>();
      trpcMock.unregisterPushToken.mutate.mockImplementationOnce(async () => {
        pushStarted.resolve(undefined);
        await pushGate.promise;
        if (!pushSucceeds) {
          throw new Error('network down');
        }
        return { success: true };
      });
      trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });
      trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
        (input: { expoToken?: string; activityTokens?: string[] }) =>
          input.expoToken === 'push-1'
            ? { expo: { id: 'push-row', updatedAt: '1' }, activity: [] }
            : {
                expo: null,
                activity: [
                  {
                    token: 'earlier-activity',
                    sessionId: null,
                    id: 'registration-earlier',
                    updatedAt: '1',
                  },
                ],
              }
      );
      deliveryMock.unregisterTokens.mockResolvedValue({ ok: false, tokens: ['later-activity'] });

      // Keep the auth epoch unchanged, as an organization switch does.
      const attempt = attemptLogoutReconciliation('u1');
      await pushStarted.promise;
      const cleanup = unregisterActivityTokensAndTombstone();
      // Let the failed scope cleanup reach its record merge while the
      // reconciliation still holds the older record.
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
      pushGate.resolve(undefined);
      await Promise.all([attempt, cleanup]);

      expect(await storedRecordFor('u1')).toMatchObject({
        userId: 'u1',
        activityTokens: ['later-activity'],
        activityRegistrations: [],
      });
      if (!pushSucceeds) {
        expect(await storedRecordFor('u1')).toMatchObject({
          pushTokens: ['push-1'],
        });
      }
      expect(await attemptLogoutReconciliation('u1')).toEqual({ kind: 'spacing-skipped' });
      await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
    }
  );

  it('records a failed scope cleanup while reconciliation remote I/O is in flight', async () => {
    seedRecords([makeRecord({ userId: 'u1', pushTokens: ['push-1'], pushLookupPending: false })]);
    const pushStarted = Promise.withResolvers<undefined>();
    const pushGate = Promise.withResolvers<undefined>();
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '1' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockImplementation(async () => {
      pushStarted.resolve(undefined);
      await pushGate.promise;
      return { success: true };
    });
    deliveryMock.unregisterTokens.mockResolvedValue({ ok: false, tokens: ['later-activity'] });

    const attempt = attemptLogoutReconciliation('u1');
    await pushStarted.promise;
    const cleanup = unregisterActivityTokensAndTombstone();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    const storedWhileRemotePending = await storedRecordFor('u1');
    const recordedWhileRemotePending = storedWhileRemotePending?.activityTokens ?? [];

    pushGate.resolve(undefined);
    await Promise.all([attempt, cleanup]);

    expect(recordedWhileRemotePending).toEqual(['later-activity']);
    expect(await storedRecordFor('u1')).toMatchObject({
      userId: 'u1',
      activityTokens: ['later-activity'],
    });
  });

  it('never throws when the unregister itself rejects', async () => {
    deliveryMock.unregisterTokens.mockRejectedValue(new Error('network down'));

    await expect(unregisterActivityTokensAndTombstone()).resolves.toBeUndefined();
    expect(store.has(LOGOUT_CLEANUP_TOMBSTONE_KEY)).toBe(false);
  });
});
