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
    readLogoutCleanupStoreReadOnly: vi.fn(),
    writeLogoutCleanupRecords: vi.fn().mockResolvedValue(undefined),
    hasLogoutCleanupObligation: (record: LogoutCleanupRecord) =>
      record.pushLookupPending || record.pushTokens.length > 0 || record.activityTokens.length > 0,
  };
});

const trpcMock = vi.hoisted(() => ({
  lookupDeliveryRegistrations: { query: vi.fn() },
  unregisterPushToken: { mutate: vi.fn() },
  unregisterActivityToken: { mutate: vi.fn() },
}));

const notificationsMock = vi.hoisted(() => ({
  getDevicePushTokenForCleanup: vi.fn(),
}));

/* eslint-disable import/first */
vi.mock('@/lib/auth/logout-cleanup', () => cleanupMock);
vi.mock('@/lib/trpc', () => ({
  trpcClient: { user: trpcMock },
}));
vi.mock('@/lib/notifications', () => notificationsMock);

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  attemptLogoutReconciliation,
  fenceLegacyUpgradeCleanup,
  hasPendingActivityUnregister,
  hasPendingPushUnregister,
  resetLogoutReconciliationForTests,
  TOMBSTONE_MAX_AGE_MS,
} from '@/lib/auth/logout-reconciliation';
import { chainSave } from '@/lib/hooks/save-chain';
import { LOGOUT_CLEANUP_TOMBSTONE_KEY } from '@/lib/storage-keys';
/* eslint-enable import/first */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Records written by these tests are fresh, so reconciliation processes them. */
const RECENT_FAILED_AT = Date.now();

function makeRecord(overrides: Partial<LogoutCleanupRecord> = {}): LogoutCleanupRecord {
  return {
    userId: 'u1',
    pushTokens: [],
    pushLookupPending: true,
    activityTokens: [],
    activityRegistrations: [],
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
    cleanupMock.readLogoutCleanupStoreReadOnly.mockImplementation(cleanupMock.defaultStoreRead);
    cleanupMock.writeLogoutCleanupRecords.mockResolvedValue(undefined);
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

  it('re-reads the device token for the owner and retires its current row version', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({
      kind: 'token',
      token: 'push-9',
    });
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '5' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      expoToken: 'push-9',
    });
    expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalledWith({
      registration: { id: 'push-row', updatedAt: '5' },
    });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('drops a null-owned pending lookup without a row lookup or delete', async () => {
    // A cold legacy upgrade stored the tombstone with no cached identity. Its
    // owner-scoped lookup can return the UTS row this session just registered,
    // so it is never looked up or deleted; the pending lookup is dropped
    // instead of re-reading a token that now names the signed-in account.
    cleanupMock.readState.records = [makeRecord({ userId: null, pushLookupPending: true })];

    const outcome = await attemptLogoutReconciliation('u2');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(notificationsMock.getDevicePushTokenForCleanup).not.toHaveBeenCalled();
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('keeps a null-owned recorded token without looking up or deleting its row', async () => {
    // Recorded before the owner is known: the device token is stable across
    // accounts, so deleting "its" row now could delete the signed-in account's
    // fresh registration. The token stays until the 30-day expiry instead.
    cleanupMock.readState.records = [
      makeRecord({ userId: null, pushTokens: ['push-9'], pushLookupPending: false }),
    ];

    const outcome = await attemptLogoutReconciliation('u2');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      expect.objectContaining({ userId: null, pushTokens: ['push-9'] }),
    ]);
  });

  it('uses the recorded push tokens instead of re-reading the device', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-stored'], pushLookupPending: false }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '5' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalledWith({
      registration: { id: 'push-row', updatedAt: '5' },
    });
    expect(notificationsMock.getDevicePushTokenForCleanup).not.toHaveBeenCalled();
  });

  it('treats a token the server no longer holds as retired', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-gone'], pushLookupPending: false }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({ expo: null, activity: [] });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('treats a re-read none outcome as terminal for the push part', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
  });

  it('keeps the lookup pending when the re-read lookup fails', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'lookup-failed' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({ pushLookupPending: true }),
    ]);
  });

  it('keeps the token that rejects and drops the token that unregistered', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-ok', 'push-failed'], pushLookupPending: false }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      ({ expoToken }: { expoToken: string }) => ({
        expo: { id: `row-${expoToken}`, updatedAt: '5' },
        activity: [],
      })
    );
    trpcMock.unregisterPushToken.mutate.mockImplementation(
      async ({ registration }: { registration: { id: string } }) => {
        await Promise.resolve();
        if (registration.id === 'row-push-failed') {
          throw new Error('server 500');
        }
        return { success: true };
      }
    );

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({ pushTokens: ['push-failed'], pushLookupPending: false }),
    ]);
  });

  it('retires each recorded activity token by its current registration version', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: ['activity-1', 'activity-2'],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: [
        { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
        { token: 'activity-2', sessionId: 'session-2', id: 'registration-2', updatedAt: '20' },
      ],
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: true,
      pendingRegistrationIds: [],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    // A record written before versions were persisted names none: the attempt reads them, and
    // never sends the token form a UTS delivery grant refuses.
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledWith({
      activityTokens: ['activity-1', 'activity-2'],
    });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [
        { id: 'registration-1', updatedAt: '10' },
        { id: 'registration-2', updatedAt: '20' },
      ],
    });
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('keeps the record when the activity unregister rejects', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: ['activity-1', 'activity-2'],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: [
        { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
        { token: 'activity-2', sessionId: null, id: 'registration-2', updatedAt: '20' },
      ],
    });
    trpcMock.unregisterActivityToken.mutate.mockRejectedValue(new Error('server 500'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        pushLookupPending: false,
        activityTokens: ['activity-1', 'activity-2'],
        activityRegistrations: [],
      }),
    ]);
  });

  it('chunks activity cleanup at 100 tokens per request', async () => {
    const tokens = Array.from({ length: 250 }, (_, index) => `activity-${index}`);
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: tokens,
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({ expo: null, activity: [] });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenNthCalledWith(1, {
      activityTokens: tokens.slice(0, 100),
    });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenNthCalledWith(2, {
      activityTokens: tokens.slice(100, 200),
    });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenNthCalledWith(3, {
      activityTokens: tokens.slice(200),
    });
  });

  it('retains only the activity chunk whose cleanup failed', async () => {
    const tokens = Array.from({ length: 150 }, (_, index) => `activity-${index}`);
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: tokens,
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      ({ activityTokens }: { activityTokens: string[] }) =>
        activityTokens[0] === 'activity-0'
          ? Promise.reject(new Error('offline'))
          : Promise.resolve({ expo: null, activity: [] })
    );

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.lookupDeliveryRegistrations.query).toHaveBeenCalledTimes(2);
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        pushLookupPending: false,
        activityTokens: tokens.slice(0, 100),
        activityRegistrations: [],
      }),
    ]);
  });

  it('retains only the activity registrations the server reports pending', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: ['activity-1', 'activity-2'],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: [
        { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
        { token: 'activity-2', sessionId: null, id: 'registration-2', updatedAt: '20' },
      ],
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['registration-2'],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        pushLookupPending: false,
        activityTokens: ['activity-2'],
        activityRegistrations: [
          { token: 'activity-2', sessionId: null, id: 'registration-2', updatedAt: '20' },
        ],
      }),
    ]);
  });

  it.each([
    ['requested uppercase, server lowercase', 'A1B2C3D4'.repeat(8), 'a1b2c3d4'.repeat(8)],
    ['requested lowercase, server mixed-case legacy', 'a1b2c3d4'.repeat(8), 'a1B2c3D4'.repeat(8)],
  ])(
    'retains a still-pending activity token across server spelling differences (%s)',
    async (_label, requestedToken, serverToken) => {
      cleanupMock.readState.records = [
        makeRecord({
          pushLookupPending: false,
          activityTokens: [requestedToken],
          activityRegistrations: [],
        }),
      ];
      trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
        expo: null,
        activity: [{ token: serverToken, sessionId: null, id: 'registration-1', updatedAt: '10' }],
      });
      trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
        success: false,
        pendingRegistrationIds: ['registration-1'],
      });

      const outcome = await attemptLogoutReconciliation('u1');

      expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
      expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
        makeRecord({
          pushLookupPending: false,
          activityTokens: [requestedToken],
          activityRegistrations: [
            { token: requestedToken, sessionId: null, id: 'registration-1', updatedAt: '10' },
          ],
        }),
      ]);
    }
  );

  it('clears the activity part after success while the push part stays outstanding', async () => {
    const failedAt = Date.now();
    cleanupMock.readState.records = [
      makeRecord({
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        activityTokens: ['activity-1'],
        activityRegistrations: [],
        failedAt,
      }),
    ];
    trpcMock.unregisterPushToken.mutate.mockRejectedValue(new Error('server 500'));
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation((input: { expoToken?: string }) =>
      input.expoToken === 'push-stored'
        ? { expo: { id: 'push-row', updatedAt: '5' }, activity: [] }
        : {
            expo: null,
            activity: [
              { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
            ],
          }
    );
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: true,
      pendingRegistrationIds: [],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledWith({
      registrations: [{ id: 'registration-1', updatedAt: '10' }],
    });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      {
        userId: 'u1',
        pushTokens: ['push-stored'],
        pushLookupPending: false,
        activityTokens: [],
        activityRegistrations: [],
        failedAt,
      },
    ]);
  });

  it('reconciles the record of an unknown identity under the signed-in account', async () => {
    cleanupMock.readState.records = [makeRecord({ userId: null, pushLookupPending: true })];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('reconciles its own record and retains the record of another account', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u2',
        pushTokens: ['other-push'],
        pushLookupPending: false,
        activityTokens: ['other-activity'],
        activityRegistrations: [],
      }),
      makeRecord({ userId: 'u1', pushLookupPending: true }),
    ];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        userId: 'u2',
        pushTokens: ['other-push'],
        pushLookupPending: false,
        activityTokens: ['other-activity'],
        activityRegistrations: [],
      }),
    ]);
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
  });

  it('skips a second attempt within the 60 s spacing window', async () => {
    cleanupMock.readState.records = [makeRecord()];
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });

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
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });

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
    const { promise: unregisterGate, resolve: openUnregisterGate } =
      Promise.withResolvers<undefined>();
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '5' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockImplementation(async () => {
      await unregisterGate;
      return { success: true };
    });

    const attempt = attemptLogoutReconciliation('u1');
    await vi.waitFor(() => {
      expect(trpcMock.unregisterPushToken.mutate).toHaveBeenCalled();
    });

    // A sign-out (or sign-in) advanced the epoch while the attempt was in
    // flight: the sign-out fence must stop the stale rewrite.
    bumpAuthEpoch();
    openUnregisterGate(undefined);

    const outcome = await attempt;

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
  });

  it('regression: stops before a versioned delete when the auth epoch moves during the lookup', async () => {
    cleanupMock.readState.records = [
      makeRecord({
        activityRegistrations: [
          { id: 'activity-row', sessionId: null, token: 'activity-1', updatedAt: '5' },
        ],
        activityTokens: ['activity-1'],
        pushLookupPending: false,
        pushTokens: ['push-1'],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(() => {
      // A sign-out (or sign-in) advanced the epoch after the lookup was dispatched.
      bumpAuthEpoch();
      return Promise.resolve({
        activity: [{ id: 'activity-row', sessionId: null, token: 'activity-1', updatedAt: '5' }],
        expo: { id: 'push-row', updatedAt: '5' },
      });
    });

    const outcome = await attemptLogoutReconciliation('u1');

    // Neither versioned delete may run under the next owner's auth, and the record stays untouched.
    expect(trpcMock.unregisterPushToken.mutate).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
  });

  it('regression: a record write rejection is retained and does not reject the attempt', async () => {
    cleanupMock.readState.records = [makeRecord()];
    trpcMock.unregisterPushToken.mutate.mockResolvedValue({ success: true });
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({ kind: 'none' });
    cleanupMock.writeLogoutCleanupRecords.mockRejectedValueOnce(new Error('secure store down'));

    // Resolves (never rejects): the mount invokes the attempt with `void` and
    // no rejection handler, so a rejection here would be unhandled.
    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
  });

  it('reports a pending activity unregister while the record still needs it', async () => {
    cleanupMock.readState.records = [makeRecord({ activityTokens: ['activity-1'] })];

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(true);
  });

  it('keeps a null-owned activity record without looking up or deleting its rows', async () => {
    // The activity lookup is owner-scoped to the signed-in account: it can
    // return that account's freshly registered rows for the same tokens, so an
    // unknown-owner record is never looked up or deleted. The record stays
    // until the 30-day expiry retires it.
    cleanupMock.readState.records = [
      makeRecord({
        userId: null,
        pushLookupPending: false,
        activityTokens: ['activity-9'],
        activityRegistrations: [],
      }),
    ];

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.lookupDeliveryRegistrations.query).not.toHaveBeenCalled();
    expect(trpcMock.unregisterActivityToken.mutate).not.toHaveBeenCalled();
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      expect.objectContaining({
        userId: null,
        activityTokens: ['activity-9'],
      }),
    ]);
  });

  it.each([
    { owner: 'u1', currentUser: 'u2', pending: false },
    { owner: null, currentUser: 'u2', pending: false },
    { owner: 'u1', currentUser: null, pending: false },
    { owner: null, currentUser: null, pending: true },
  ])(
    'scopes the activity guard to owner $owner and current user $currentUser',
    async ({ owner, currentUser, pending }) => {
      cleanupMock.readState.records = [
        makeRecord({
          userId: owner,
          activityTokens: ['activity-1'],
          activityRegistrations: [],
        }),
      ];

      await expect(hasPendingActivityUnregister(currentUser)).resolves.toBe(pending);
    }
  );

  it('does not block a new account when the other record survives and the retry is spacing-skipped', async () => {
    cleanupMock.readState.records = [makeRecord({ activityTokens: ['activity-1'] })];

    await attemptLogoutReconciliation('u2');
    expect(await attemptLogoutReconciliation('u2')).toEqual({ kind: 'spacing-skipped' });
    await expect(hasPendingActivityUnregister('u2')).resolves.toBe(false);
  });

  it('reports no pending activity unregister when the record needs only the push part', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];

    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });

  it('reports no pending activity unregister when no record exists', async () => {
    await expect(hasPendingActivityUnregister('u1')).resolves.toBe(false);
  });

  it('reports a pending activity unregister while the store cannot be read', async () => {
    cleanupMock.readState.records = [makeRecord({ activityTokens: ['activity-1'] })];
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
    cleanupMock.readState.records = [makeRecord({ activityTokens: ['activity-1'] })];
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

  it('parks Expo registration for the signed-in account and not for an unknown owner', async () => {
    // A failed retirement leaves a record that owes this token an unregister.
    // When the record belongs to the signed-in account, registering now would
    // let the retry delete the fresh UTS row by its current version.
    cleanupMock.readState.records = [makeRecord({ userId: 'u1', pushLookupPending: true })];
    await expect(hasPendingPushUnregister('u1', 'ExponentPushToken[device]')).resolves.toBe(true);

    // An unknown-owner record may belong to another account. Parking on it
    // would block this account's registration until the 30-day expiry, so it
    // never parks a signed-in user.
    cleanupMock.readState.records = [makeRecord({ userId: null, pushLookupPending: true })];
    await expect(hasPendingPushUnregister('u1', 'ExponentPushToken[device]')).resolves.toBe(false);

    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u1',
        pushLookupPending: false,
        pushTokens: ['ExponentPushToken[other]'],
      }),
    ];
    await expect(hasPendingPushUnregister('u1', 'ExponentPushToken[device]')).resolves.toBe(false);
    await expect(hasPendingPushUnregister('u1', 'ExponentPushToken[other]')).resolves.toBe(true);
    await expect(hasPendingPushUnregister('u2', 'ExponentPushToken[other]')).resolves.toBe(false);
  });

  it('does not deadlock sign-in reconciliation against a failing legacy unregister', async () => {
    const order: string[] = [];
    cleanupMock.readLogoutCleanupStore.mockImplementation(async () => {
      order.push('read-store');
      const read = await cleanupMock.defaultStoreRead();
      return read;
    });
    // The failed legacy unregister merges its record through the tombstone
    // chain, exactly as `chainLogoutCleanupRecords` does. If reconciliation
    // held that chain while awaiting the fence, each would wait on the other
    // and this test would time out instead of settling.
    const upgradeCleanup = fenceLegacyUpgradeCleanup(async () => {
      await Promise.resolve();
      await chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, async () => {
        await Promise.resolve();
        order.push('merge');
      });
    });
    const attempt = attemptLogoutReconciliation('u1');

    await expect(upgradeCleanup).resolves.toBeUndefined();
    await expect(attempt).resolves.toEqual({ kind: 'no-tombstone' });
    expect(order).toEqual(['merge', 'read-store']);
  });

  it('releases the tombstone chain while remote reconciliation is in flight', async () => {
    cleanupMock.readState.records = [
      makeRecord({ pushTokens: ['push-1'], pushLookupPending: false }),
    ];
    const remoteStarted = Promise.withResolvers<undefined>();
    const remoteGate = Promise.withResolvers<undefined>();
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '5' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockImplementation(async () => {
      remoteStarted.resolve(undefined);
      await remoteGate.promise;
      return { success: true };
    });

    const attempt = attemptLogoutReconciliation('u1');
    await remoteStarted.promise;

    // Another writer must be able to take the chain while the remote delete is
    // still waiting on the network.
    let chainProgressed = false;
    const concurrentSave = chainSave(LOGOUT_CLEANUP_TOMBSTONE_KEY, () => {
      chainProgressed = true;
      return Promise.resolve();
    });
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    const progressedWhileRemotePending = chainProgressed;

    remoteGate.resolve(undefined);
    await Promise.all([attempt, concurrentSave]);
    expect(progressedWhileRemotePending).toBe(true);
  });

  it('merges reconciliation deltas into records written while remote I/O was in flight', async () => {
    const failedAt = Date.now();
    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u1',
        pushTokens: ['push-1'],
        pushLookupPending: false,
        activityTokens: ['activity-1', 'activity-2'],
        activityRegistrations: [
          { token: 'activity-1', sessionId: null, id: 'old-activity-1', updatedAt: '1' },
          { token: 'activity-2', sessionId: null, id: 'old-activity-2', updatedAt: '2' },
        ],
        failedAt,
      }),
    ];
    const remoteStarted = Promise.withResolvers<undefined>();
    const remoteGate = Promise.withResolvers<undefined>();
    trpcMock.lookupDeliveryRegistrations.query.mockImplementation(
      (input: { expoToken?: string; activityTokens?: string[] }) =>
        input.expoToken === 'push-1'
          ? { expo: { id: 'push-row', updatedAt: '5' }, activity: [] }
          : {
              expo: null,
              activity: [
                { token: 'activity-1', sessionId: null, id: 'activity-row-1', updatedAt: '5' },
                { token: 'activity-2', sessionId: null, id: 'activity-row-2', updatedAt: '6' },
              ],
            }
    );
    trpcMock.unregisterPushToken.mutate.mockImplementation(async () => {
      remoteStarted.resolve(undefined);
      await remoteGate.promise;
      return { success: true };
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['activity-row-1'],
    });
    const concurrentRegistration = {
      token: 'activity-concurrent',
      sessionId: null,
      id: 'concurrent-row',
      updatedAt: '7',
    };
    const serverPendingRegistration = {
      token: 'activity-1',
      sessionId: null,
      id: 'activity-row-1',
      updatedAt: '5',
    };
    const concurrentOther = makeRecord({
      userId: 'u2',
      pushTokens: ['other-push'],
      pushLookupPending: false,
    });

    const attempt = attemptLogoutReconciliation('u1');
    await remoteStarted.promise;

    // A concurrent writer adds push/activity obligations and another account
    // while the remote delete is still waiting on the network.
    cleanupMock.readState.records = [
      makeRecord({
        userId: 'u1',
        pushTokens: ['push-1', 'push-concurrent'],
        pushLookupPending: true,
        activityTokens: ['activity-1', 'activity-2', 'activity-concurrent'],
        activityRegistrations: [
          { token: 'activity-1', sessionId: null, id: 'stale-activity-1', updatedAt: '3' },
          { token: 'activity-2', sessionId: null, id: 'stale-activity-2', updatedAt: '4' },
          concurrentRegistration,
        ],
        failedAt,
      }),
      concurrentOther,
    ];

    remoteGate.resolve(undefined);
    const outcome = await attempt;

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      concurrentOther,
      {
        userId: 'u1',
        pushTokens: ['push-concurrent'],
        pushLookupPending: true,
        activityTokens: ['activity-1', 'activity-concurrent'],
        activityRegistrations: [concurrentRegistration, serverPendingRegistration],
        failedAt,
      },
    ]);
  });

  it('appends a newly discovered push token whose unregister fails', async () => {
    cleanupMock.readState.records = [makeRecord({ pushLookupPending: true })];
    notificationsMock.getDevicePushTokenForCleanup.mockResolvedValue({
      kind: 'token',
      token: 'push-discovered',
    });
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: { id: 'push-row', updatedAt: '5' },
      activity: [],
    });
    trpcMock.unregisterPushToken.mutate.mockRejectedValue(new Error('server 500'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({ pushTokens: ['push-discovered'], pushLookupPending: false }),
    ]);
  });

  it.each(['unreadable', 'unsupported'] as const)(
    'leaves the store untouched when it becomes %s before Phase 3 writes',
    async state => {
      cleanupMock.readState.records = [
        makeRecord({ pushTokens: ['push-1'], pushLookupPending: false }),
      ];
      const remoteStarted = Promise.withResolvers<undefined>();
      const remoteGate = Promise.withResolvers<undefined>();
      trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
        expo: { id: 'push-row', updatedAt: '5' },
        activity: [],
      });
      trpcMock.unregisterPushToken.mutate.mockImplementation(async () => {
        remoteStarted.resolve(undefined);
        await remoteGate.promise;
        return { success: true };
      });

      const attempt = attemptLogoutReconciliation('u1');
      await remoteStarted.promise;
      cleanupMock.readState[state] = true;
      remoteGate.resolve(undefined);

      const outcome = await attempt;

      expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
      expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
    }
  );

  it('batches activity deletes at 200 registrations per request', async () => {
    const token = 'activity-many-rows';
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: [token],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: Array.from({ length: 201 }, (_, index) => ({
        token,
        sessionId: `session-${index}`,
        id: `registration-${index}`,
        updatedAt: '10',
      })),
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({ success: true });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: true });
    const deleteCalls = trpcMock.unregisterActivityToken.mutate.mock.calls as [
      { registrations: unknown[] },
    ][];
    expect(deleteCalls.map(([input]) => input.registrations.length)).toEqual([200, 1]);
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([]);
  });

  it('keeps tokens owning registrations in a failed delete chunk outstanding', async () => {
    const tokens = ['activity-a', 'activity-b'];
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: tokens,
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: tokens.flatMap(token =>
        Array.from({ length: 150 }, (_, index) => ({
          token,
          sessionId: `session-${index}`,
          id: `${token}-registration-${index}`,
          updatedAt: '10',
        }))
      ),
    });
    trpcMock.unregisterActivityToken.mutate
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error('server 500'));

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    const written = cleanupMock.writeLogoutCleanupRecords.mock.calls[0]?.[0] as
      | LogoutCleanupRecord[]
      | undefined;
    expect(written).toHaveLength(1);
    expect(written?.[0]?.activityTokens).toEqual(['activity-b']);
    expect(written?.[0]?.activityRegistrations).toEqual([]);
  });

  it.each([
    ['missing', { success: false }],
    ['non-array', { success: false, pendingRegistrationIds: 'registration-1' }],
    ['chunk-mismatched', { success: false, pendingRegistrationIds: ['registration-1', 'other'] }],
  ])(
    'keeps every registration in the chunk unresolved when pendingRegistrationIds is %s',
    async (_label, answer) => {
      cleanupMock.readState.records = [
        makeRecord({
          pushLookupPending: false,
          activityTokens: ['activity-1', 'activity-2'],
          activityRegistrations: [],
        }),
      ];
      trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
        expo: null,
        activity: [
          { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
          { token: 'activity-2', sessionId: null, id: 'registration-2', updatedAt: '20' },
        ],
      });
      trpcMock.unregisterActivityToken.mutate.mockResolvedValue(answer);

      const outcome = await attemptLogoutReconciliation('u1');

      expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
      expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
        makeRecord({
          pushLookupPending: false,
          activityTokens: ['activity-1', 'activity-2'],
          activityRegistrations: [
            { token: 'activity-1', sessionId: null, id: 'registration-1', updatedAt: '10' },
            { token: 'activity-2', sessionId: null, id: 'registration-2', updatedAt: '20' },
          ],
        }),
      ]);
    }
  );

  it('stops dispatching further delete chunks when the auth epoch moves', async () => {
    const token = 'activity-many-rows';
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: [token],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: Array.from({ length: 201 }, (_, index) => ({
        token,
        sessionId: `session-${index}`,
        id: `registration-${index}`,
        updatedAt: '10',
      })),
    });
    trpcMock.unregisterActivityToken.mutate.mockImplementation(() => {
      bumpAuthEpoch();
      return Promise.resolve({ success: true });
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(trpcMock.unregisterActivityToken.mutate).toHaveBeenCalledTimes(1);
    expect(cleanupMock.writeLogoutCleanupRecords).not.toHaveBeenCalled();
  });

  it('preserves all matching activity token spelling aliases while a registration is pending', async () => {
    const lower = 'a1b2c3d4'.repeat(8);
    const upper = lower.toUpperCase();
    cleanupMock.readState.records = [
      makeRecord({
        pushLookupPending: false,
        activityTokens: [lower, upper],
        activityRegistrations: [],
      }),
    ];
    trpcMock.lookupDeliveryRegistrations.query.mockResolvedValue({
      expo: null,
      activity: [{ token: lower, sessionId: null, id: 'registration-1', updatedAt: '10' }],
    });
    trpcMock.unregisterActivityToken.mutate.mockResolvedValue({
      success: false,
      pendingRegistrationIds: ['registration-1'],
    });

    const outcome = await attemptLogoutReconciliation('u1');

    expect(outcome).toEqual({ kind: 'attempted', tombstoneDeleted: false });
    expect(cleanupMock.writeLogoutCleanupRecords).toHaveBeenCalledWith([
      makeRecord({
        pushLookupPending: false,
        activityTokens: [lower, upper],
        activityRegistrations: [
          { token: lower, sessionId: null, id: 'registration-1', updatedAt: '10' },
          { token: upper, sessionId: null, id: 'registration-1', updatedAt: '10' },
        ],
      }),
    ]);
  });
});
