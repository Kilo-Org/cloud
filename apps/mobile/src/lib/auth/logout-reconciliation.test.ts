/* eslint-disable max-lines -- one cohesive reconciliation suite: read/clean/write of the per-account record store shares the same mocks */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type LogoutCleanupRecord } from '@/lib/auth/logout-cleanup';

const cleanupMock = vi.hoisted(() => {
  const readState: {
    records: LogoutCleanupRecord[];
    unreadable: boolean;
    unsupported: boolean;
    corrupt: boolean;
  } = {
    records: [],
    unreadable: false,
    unsupported: false,
    corrupt: false,
  };
  return {
    readState,
    defaultStoreRead: async () => {
      await Promise.resolve();
      if (readState.unreadable) {
        return { status: 'unreadable' } as const;
      }
      if (readState.unsupported) {
        return { status: 'unsupported' } as const;
      }
      if (readState.corrupt) {
        return { status: 'corrupt' } as const;
      }
      return { status: 'records', records: readState.records } as const;
    },
    awaitActivityCleanupSettled: vi.fn().mockResolvedValue(undefined),
    readLogoutCleanupStore: vi.fn(),
    writeLogoutCleanupRecords: vi.fn().mockResolvedValue(undefined),
    hasLogoutCleanupObligation: (record: LogoutCleanupRecord) =>
      record.pushLookupPending || record.pushTokens.length > 0 || record.needsActivityUnregister,
  };
});

const trpcMock = vi.hoisted(() => ({
  lookupDeliveryRegistrations: { query: vi.fn() },
  unregisterPushToken: { mutate: vi.fn() },
  unregisterActivityToken: { mutate: vi.fn() },
}));

const notificationsMock = vi.hoisted(() => ({
  getDevicePushTokenOutcome: vi.fn(),
}));

const journalMock = vi.hoisted(() => ({
  journalDeliveryVersions: vi.fn(),
  settleDeliveryVersions: vi.fn(),
}));

/* eslint-disable import/first */
vi.mock('@/lib/auth/logout-cleanup', () => cleanupMock);
vi.mock('@/lib/trpc', () => ({
  trpcClient: { user: trpcMock },
}));
vi.mock('@/lib/notifications', () => notificationsMock);
vi.mock('@/lib/auth/delivery-journal', () => journalMock);

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setManagedAuthOwner } from '@/lib/auth/managed-owner';
import {
  attemptLogoutReconciliation,
  hasPendingActivityUnregister,
  hasPendingPushUnregister,
  resetLogoutReconciliationForTests,
  TOMBSTONE_MAX_AGE_MS,
} from '@/lib/auth/logout-reconciliation';
/* eslint-enable import/first */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Records written by these tests are fresh, so reconciliation processes them. */
const RECENT_FAILED_AT = Date.now();

function makeRecord(overrides: Partial<LogoutCleanupRecord> = {}): LogoutCleanupRecord {
  return {
    userId: 'u1',
    pushTokens: [],
    pushLookupPending: true,
    needsActivityUnregister: false,
    activityTokens: [],
    failedAt: RECENT_FAILED_AT,
    ...overrides,
  };
}

describe('attemptLogoutReconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLogoutReconciliationForTests();
    cleanupMock.readState.records = [];
    cleanupMock.readState.unreadable = false;
    cleanupMock.readState.unsupported = false;
    cleanupMock.readState.corrupt = false;
    cleanupMock.readLogoutCleanupStore.mockImplementation(cleanupMock.defaultStoreRead);
    cleanupMock.writeLogoutCleanupRecords.mockResolvedValue(undefined);
    // The journal holds every observed version before its retire is sent.
    journalMock.journalDeliveryVersions.mockResolvedValue(undefined);
    journalMock.settleDeliveryVersions.mockResolvedValue(undefined);
    setManagedAuthOwner({ kind: 'account', userId: 'u1', epoch: currentAuthEpoch() });
    // Each token names one owned row, observed at version 1.
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      async (input: { expoToken?: string; activityTokens?: string[] }) => {
        await Promise.resolve();
        return {
          expo:
            input.expoToken === undefined ? null : { id: `id:${input.expoToken}`, updatedAt: '1' },
          activity: (input.activityTokens ?? []).map(token => ({
            id: `id:${token}`,
            updatedAt: '1',
            token,
            sessionId: null,
          })),
        };
      }
    );
  });

  it('returns no-record and makes no network call when nothing is pending', async () => {
    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'no-tombstone' });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('leaves an unreadable store untouched without a network call', async () => {
    cleanupMock.readState.unreadable = true;

    const outcome = await attemptLogoutReconciliation('u1');

    // A store that cannot be read must not be rewritten from an empty list.
    expect(outcome).toEqual({ kind: 'unreadable-store' });
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('leaves an unsupported store untouched without a network call', async () => {
    cleanupMock.readState.unsupported = true;

    const outcome = await attemptLogoutReconciliation('u1');

    // A payload this build cannot interpret records nothing it can retry, so
    // the payload stays for the build that wrote it.
    expect(outcome).toEqual({ kind: 'unreadable-store' });
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('repairs a store payload that is not valid JSON', async () => {
    cleanupMock.readState.corrupt = true;

    const outcome = await attemptLogoutReconciliation('u1');

    // Nothing in an unparseable payload is recoverable, so the attempt
    // replaces it with the empty list instead of retrying it forever.
    expect(outcome).toEqual({ kind: 'corrupt-repaired' });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('discards a record older than 30 days without a network call', async () => {
    cleanupMock.readState.records = [
      makeRecord({ failedAt: Date.now() - TOMBSTONE_MAX_AGE_MS - DAY_MS }),
    ];

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'expired-discarded' });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('retains an expired record when its rewrite rejects', async () => {
    cleanupMock.readState.records = [
      makeRecord({ failedAt: Date.now() - TOMBSTONE_MAX_AGE_MS - DAY_MS }),
    ];
    cleanupMock.writeLogoutCleanupRecords.mockRejectedValueOnce(new Error('secure store down'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'expired-retained' });
  });

  it('keeps a record of another known account untouched', async () => {
    cleanupMock.readState.records = [
      makeRecord({ userId: 'u1', pushTokens: ['push-stored'], pushLookupPending: false }),
    ];

    const outcome = await attemptLogoutReconciliation('u2');

    // The unregister needs the other account's auth, so this attempt leaves
    // the record for that account and its expiry to settle.
    expect(outcome).toEqual({ kind: 'different-user-retained' });
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('purges an expired record of another account', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u1',
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        failedAt: Date.now() - TOMBSTONE_MAX_AGE_MS - DAY_MS,
      }),
    ];

    const outcome = await attemptLogoutReconciliation('u2');

    expect(outcome).toEqual({ kind: 'expired-discarded' });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('re-reads the device token for the owner and clears the record', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({
      kind: 'token',
      token: 'push-9',
    });
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalledWith({
      registration: { id: 'id:push-9', updatedAt: '1' },
    });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('uses the recorded push tokens instead of re-reading the device', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-stored'], pushLookupPending: false }),
    ];
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalledWith({
      registration: { id: 'id:push-stored', updatedAt: '1' },
    });
    expect(notificationsMock.getDevicePushTokenOutcome).not.toHaveBeenCalled();
  });

  it('treats a re-read none outcome as terminal for the push part', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'none' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('keeps the record and journals nothing when the re-read lookup fails', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'lookup-failed' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(journalMock.journalDeliveryVersions).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
  });

  it('journals the version whose retire rejects instead of keeping its token', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-ok', 'push-failed'], pushLookupPending: false }),
    ];
    trpcMock.unregisterPushToken.mutate.mockImplementation(
      async ({ registration }: { registration: { id: string } }) => {
        await Promise.resolve();
        if (registration.id === 'id:push-failed') {
          throw new Error('server 500');
        }
        return { success: true };
      }
    );

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(journalMock.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [
        { id: 'id:push-ok', updatedAt: '1' },
        { id: 'id:push-failed', updatedAt: '1' },
      ],
      activity: [],
    });
    expect(journalMock.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [{ id: 'id:push-ok', updatedAt: '1' }],
      activity: [],
    });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('unregisters each recorded activity token and clears the record when all succeed', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1', 'activity-2'],
      }),
    ];
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterActivityToken.mutate.mock.calls).toEqual([
      [
        {
          registrations: [
            { id: 'id:activity-1', updatedAt: '1' },
            { id: 'id:activity-2', updatedAt: '1' },
          ],
        },
        { signal: undefined },
      ],
    ]);
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('leaves the versions of a rejected activity retire in the journal, not the record', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1', 'activity-2'],
      }),
    ];
    trpcMock.unregisterActivityToken.mutate.mockRejectedValueOnce(new Error('server 500'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(journalMock.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [],
      activity: [],
    });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('clears both parts once the rejected push version is journaled', async () => {
    const failedAt = Date.now();
    cleanupMock.readState.records = [
      makeRecord({
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
        failedAt,
      }),
    ];
    trpcMock.unregisterPushToken.mutate.mockRejectedValue(new Error('server 500'));
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith(
      { registrations: [{ id: 'id:activity-1', updatedAt: '1' }] },
      { signal: undefined }
    );
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('reconciles its own record and retains the record of another account', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u2',
        pushTokens: ['other-push'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['other-activity'],
      }),
      makeRecord({ userId: 'u1', pushLookupPending: true }),
    ];
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'none' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        userId: 'u2',
        pushTokens: ['other-push'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['other-activity'],
      }),
    ]);
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('skips a second attempt within the 60 s spacing window', async () => {
    cleanupMock.readState.records = [makeRecord()];
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'none' });

    const first = await attemptLogoutReconciliation('u1');
    const second = await attemptLogoutReconciliation('u1');

    expect(first.kind).toBe('attempted');
    expect(second).toEqual({ kind: 'spacing-skipped' });
  });

  it('single-flights concurrent attempts', async () => {
    const { promise: readGate, resolve: openReadGate } = Promise.withResolvers<undefined>();
    cleanupMock.readLogoutCleanupStore.mockImplementation(async () => {
      await readGate;
      return { status: 'records' as const, records: [makeRecord()] };
    });
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'none' });

    const first = attemptLogoutReconciliation('u1');
    const second = attemptLogoutReconciliation('u1');

    expect(await second).toEqual({ kind: 'in-flight' });
    openReadGate(undefined);
    const firstOutcome = await first;
    expect(firstOutcome.kind).toBe('attempted');
  });

  it('regression: retains the record when the auth epoch moves during the attempt', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-1'], pushLookupPending: false }),
    ];
    const { promise: lookupGate, resolve: openLookupGate } = Promise.withResolvers<undefined>();
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(async () => {
      await lookupGate;
      return { expo: { id: 'id:push-1', updatedAt: '1' }, activity: [] };
    });

    const attempt = attemptLogoutReconciliation('u1');
    await vi.waitFor(() => {
      expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalled();
    });

    // A sign-out (or sign-in) advanced the epoch while the attempt was in
    // flight: the fence stops the stale journal entry, rewrite, and retire.
    bumpAuthEpoch();
    openLookupGate(undefined);

    const outcome = await attempt;

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(journalMock.journalDeliveryVersions).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('regression: a record write rejection is retained and does not reject the attempt', async () => {
    cleanupMock.readState.records = [makeRecord()];
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({ kind: 'none' });
    cleanupMock.writeLogoutCleanupRecords.mockRejectedValueOnce(new Error('secure store down'));

    // Resolves (never rejects): the mount invokes the attempt with `void` and
    // no rejection handler, so a rejection here would be unhandled.
    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
  });

  it('reports a pending activity unregister while the record still needs it', async () => {
    cleanupMock.readState.records = [
      makeRecord({ needsActivityUnregister: true, activityTokens: ['activity-1'] }),
    ];

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it.each([
    { owner: 'u1', currentUser: 'u2', pending: false },
    { owner: null, currentUser: 'u2', pending: true },
    { owner: 'u1', currentUser: null, pending: true },
  ])(
    'scopes the activity guard to owner $owner and current user $currentUser',
    async ({ owner, currentUser, pending }) => {
      cleanupMock.readState.records = [
        makeRecord({
          userId: owner,
          needsActivityUnregister: true,
          activityTokens: ['activity-1'],
        }),
      ];

      await expect(hasPendingActivityUnregister(currentUser)).resolves.toBe(pending);
    }
  );

  it('does not block a new account when the other record survives and the retry is spacing-skipped', async () => {
    cleanupMock.readState.records = [
      makeRecord({ needsActivityUnregister: true, activityTokens: ['activity-1'] }),
    ];

    await attemptLogoutReconciliation('u2');
    expect(await attemptLogoutReconciliation('u2')).toEqual({ kind: 'spacing-skipped' });
    await expect(hasPendingActivityUnregister('u2')).resolves.toBe(false);
  });

  it('reports no pending activity unregister when the record needs only the push part', async () => {
    cleanupMock.readState.records = [
      makeRecord({ needsActivityUnregister: false, pushLookupPending: true }),
    ];

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });

  it('reports no pending activity unregister when no record exists', async () => {
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });

  it('reports a pending activity unregister while the store cannot be read', async () => {
    cleanupMock.readState.records = [
      makeRecord({ needsActivityUnregister: true, activityTokens: ['activity-1'] }),
    ];
    cleanupMock.readState.unreadable = true;

    // A failed read says nothing about what the store holds, so registration
    // waits for a later read to decide.
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it('reports a pending activity unregister for an unreadable store holding no known record', async () => {
    cleanupMock.readState.unreadable = true;

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it('lets registration start again once the store is readable and holds no obligation', async () => {
    cleanupMock.readState.unreadable = true;
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);

    cleanupMock.readState.unreadable = false;

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });

  it('still reports the recorded obligation once the store is readable again', async () => {
    cleanupMock.readState.unreadable = true;
    cleanupMock.readState.records = [
      makeRecord({ needsActivityUnregister: true, activityTokens: ['activity-1'] }),
    ];
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);

    cleanupMock.readState.unreadable = false;

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it('reports no pending activity unregister for a payload this build cannot interpret', async () => {
    cleanupMock.readState.unsupported = true;

    // No record of that payload is readable for this build, so registration
    // does not wait while it exists.
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });
});

describe('attemptLogoutReconciliation version guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLogoutReconciliationForTests();
    cleanupMock.readState.records = [];
    cleanupMock.readState.unreadable = false;
    cleanupMock.readState.unsupported = false;
    cleanupMock.readState.corrupt = false;
    cleanupMock.readLogoutCleanupStore.mockImplementation(cleanupMock.defaultStoreRead);
    cleanupMock.writeLogoutCleanupRecords.mockResolvedValue(undefined);
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({
      success: true,
      pendingRegistrationIds: [],
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: true,
      pendingRegistrationIds: [],
    });
    journalMock.journalDeliveryVersions.mockResolvedValue(undefined);
    journalMock.settleDeliveryVersions.mockResolvedValue(undefined);
    setManagedAuthOwner({ kind: 'account', userId: 'u1', epoch: currentAuthEpoch() });
  });

  it('retires each recorded token at the version its owned lookup observed', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      async (input: { expoToken?: string }) => {
        await Promise.resolve();
        return input.expoToken === undefined
          ? {
              expo: null,
              activity: [{ id: 'a1', updatedAt: '7.5', token: 'activity-1', sessionId: null }],
            }
          : { expo: { id: 'p1', updatedAt: '4.5' }, activity: [] };
      }
    );

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      expoToken: 'push-stored',
    });
    expect(trpcMock.unregisterPushToken.mutate.mock.calls).toEqual([
      [{ registration: { id: 'p1', updatedAt: '4.5' } }],
    ]);
    expect(trpcMock.unregisterActivityToken.mutate.mock.calls).toEqual([
      [{ registrations: [{ id: 'a1', updatedAt: '7.5' }] }, { signal: undefined }],
    ]);
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('re-reads the device token and retires its observed push row', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenOutcome.mockResolvedValue({
      kind: 'token',
      token: 'push-9',
    });
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'p9', updatedAt: '9.5' },
      activity: [],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalledWith({
      registration: { id: 'p9', updatedAt: '9.5' },
    });
  });

  it('journals the observed versions and deletes the record before any retire is sent', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
      }),
    ];
    const row = { id: 'a1', updatedAt: '7.5', token: 'activity-1', sessionId: null };
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'p1', updatedAt: '4.5' },
      activity: [row],
    });
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['p1'],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(journalMock.journalDeliveryVersions).toHaveBeenCalledExactlyOnceWith('u1', {
      expo: [{ id: 'p1', updatedAt: '4.5' }],
      activity: [row],
    });
    expect(journalMock.journalDeliveryVersions).toHaveBeenCalledBefore(
      cleanupMock.writeLogoutCleanupRecords
    );
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledBefore(
      trpcMock.unregisterPushToken.mutate
    );
    // A version a newer registration kept stays owed in the journal, never in the record.
    expect(journalMock.settleDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [],
      activity: [row],
    });
  });

  it('keeps the record, looks nothing up again, and parks push registration when its delete fails', async () => {
    const record = makeRecord({ pushTokens: ['push-stored'], pushLookupPending: false });
    cleanupMock.readState.records = [record];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'p1', updatedAt: '4.5' },
      activity: [],
    });
    cleanupMock.writeLogoutCleanupRecords.mockRejectedValueOnce(new Error('keychain locked'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(journalMock.journalDeliveryVersions).toHaveBeenCalledWith('u1', {
      expo: [{ id: 'p1', updatedAt: '4.5' }],
      activity: [],
    });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    // While the record exists, no registration can write a newer row for the retry to observe.
    await expect(hasPendingPushUnregister('u1')).resolves.toBe(true);
  });

  it('keeps the record and sends nothing when the journal cannot hold the observed versions', async () => {
    const record = makeRecord({
      pushTokens: ['push-stored'],
      pushLookupPending: false,
      needsActivityUnregister: true,
      activityTokens: ['activity-1'],
    });
    cleanupMock.readState.records = [record];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'p1', updatedAt: '4.5' },
      activity: [{ id: 'a1', updatedAt: '7.5', token: 'activity-1', sessionId: null }],
    });
    journalMock.journalDeliveryVersions.mockRejectedValue(new Error('keychain locked'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('drops a record of no known account without applying it under the signed-in account', async () => {
    const other = makeRecord({ userId: 'u3' });
    cleanupMock.readState.records = [
      makeRecord({
        userId: null,
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
      }),
      other,
    ];

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(journalMock.journalDeliveryVersions).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([other]);
  });

  it('sends nothing while another account owns the managed session', async () => {
    const record = makeRecord({
      pushTokens: ['push-stored'],
      pushLookupPending: false,
      needsActivityUnregister: true,
      activityTokens: ['activity-1'],
    });
    cleanupMock.readState.records = [record];
    setManagedAuthOwner({ kind: 'account', userId: 'u2', epoch: currentAuthEpoch() });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'different-user-retained' });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
  });

  it('sends no retire when the account owns no row for a recorded token', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        needsActivityUnregister: true,
        activityTokens: ['activity-1'],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({ expo: null, activity: [] });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });
});
