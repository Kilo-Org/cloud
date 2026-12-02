import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildOpaqueScopeKey,
  type GlanceableAgentsSnapshot,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

import { type ManagedAuthOwner } from '@/lib/auth/managed-owner';
import { type readOrganizationForReconnect } from '@/lib/glanceable/scope';
import {
  ACTIVE_USER_ID_KEY,
  AUTH_TOKEN_KEY,
  ORGANIZATION_STORAGE_KEY,
  REFRESH_TOKEN_KEY,
} from '@/lib/storage-keys';

import { type SessionRestoreScope, type SessionRestoreScopeReader } from './session-follow-restore';

const mocks = vi.hoisted(() => {
  const auth: { owner: ManagedAuthOwner } = { owner: { kind: 'unresolved' } };
  return {
    managed: false,
    auth,
    endImmediate: vi.fn(),
    isGlanceableRestoreUnavailable: vi.fn<() => boolean>(),
    readOrganization: vi.fn<typeof readOrganizationForReconnect>(),
    sweepStrayActivities: vi.fn(),
    adoptNativeActivity: vi.fn(),
    getLastGlanceableSnapshot: vi.fn<() => GlanceableAgentsSnapshot | null>(),
    restorePersistedGlanceable: vi.fn().mockResolvedValue(undefined),
    getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
    restoreFollowedSessionCards: vi.fn<(read: SessionRestoreScopeReader) => Promise<void>>(),
    reportSecureStoreFailure: vi.fn(),
  };
});

const KEYCHAIN_LOCKED = new Error('keychain unavailable');

// The adoption hands the token to the delivery and reads the keychain; both are
// native graphs this suite never needs to run.
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_USES_UTS() {
    return mocks.managed;
  },
}));
vi.mock('@/lib/auth/managed-owner', () => ({ getManagedAuthOwner: () => mocks.auth.owner }));
vi.mock('@/lib/glanceable/live-activity-switch', () => ({ getLiveActivityEnabled: () => true }));
vi.mock('@/lib/glanceable/scope', () => ({ readOrganizationForReconnect: mocks.readOrganization }));
vi.mock('expo-secure-store', () => ({ getItemAsync: mocks.getItemAsync }));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: mocks.getLastGlanceableSnapshot,
  getGlanceableSnapshotForSignedInScope: mocks.getLastGlanceableSnapshot,
  isGlanceableRestoreSettled: () => true,
  isGlanceableRestoreUnavailable: mocks.isGlanceableRestoreUnavailable,
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));
vi.mock('./ios-sink', () => ({
  adoptNativeActivity: mocks.adoptNativeActivity,
  iosSink: { endImmediate: mocks.endImmediate },
  sweepStrayActivities: mocks.sweepStrayActivities,
}));
vi.mock('./session-follow-restore', () => ({
  restoreFollowedSessionCards: mocks.restoreFollowedSessionCards,
}));
vi.mock('@/lib/telemetry/secure-store-events', () => ({
  reportSecureStoreFailure: mocks.reportSecureStoreFailure,
}));

const { adoptPushStartedActivity, restoreStoredSessionCards } = await import('./adopt-activity');

const SNAPSHOT = { status: 'happy', scopeKey: 'scope' } as unknown as GlanceableAgentsSnapshot;

/** The scope the restore would read, through the reader the call received. */
function restoredScope(): Promise<SessionRestoreScope | undefined> {
  const read = mocks.restoreFollowedSessionCards.mock.lastCall?.[0];
  if (read === undefined) {
    return Promise.resolve(undefined);
  }
  return read();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.managed = false;
  mocks.auth.owner = { kind: 'unresolved' };
  mocks.isGlanceableRestoreUnavailable.mockReturnValue(false);
  mocks.readOrganization.mockResolvedValue({ status: 'value', value: null, isCurrent: () => true });
  mocks.restoreFollowedSessionCards.mockReset();
  mocks.getLastGlanceableSnapshot.mockReturnValue(null);
  mocks.getItemAsync.mockResolvedValue(null);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
});

describe('adoptPushStartedActivity', () => {
  it('sweeps the surface at launch even when nothing can be adopted', async () => {
    await adoptPushStartedActivity();

    expect(mocks.restorePersistedGlanceable).toHaveBeenCalledTimes(1);
    expect(mocks.sweepStrayActivities).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('sweeps before handing a card to the server', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === ACTIVE_USER_ID_KEY ? 'user-1' : 'org-9')
    );

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, {
      userId: 'user-1',
      organizationId: 'org-9',
    });
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    expect(mocks.sweepStrayActivities.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.adoptNativeActivity.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('rebuilds the followed session cards with the stored scope', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === ACTIVE_USER_ID_KEY ? 'user-1' : null)
    );

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: null },
    });
  });

  it('reports a keychain with no account and no credential as signed out', async () => {
    await adoptPushStartedActivity();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();

    await restoreStoredSessionCards();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
  });

  it('keeps the cards when a credential is stored but the account hint is not', async () => {
    // The hint is written best effort, so a signed-in device can hold its
    // tokens without the hint.
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === AUTH_TOKEN_KEY ? 'access-token' : null)
    );

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('counts a refresh token alone as a stored credential', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === REFRESH_TOKEN_KEY ? 'refresh-token' : null)
    );

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('keeps the cards when the credential read cannot answer', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === AUTH_TOKEN_KEY ? Promise.reject(KEYCHAIN_LOCKED) : Promise.resolve(null)
    );

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('retries a null credential read before reporting a sign-out', async () => {
    let authReads = 0;
    mocks.getItemAsync.mockImplementation((key: string) => {
      if (key !== AUTH_TOKEN_KEY) {
        return Promise.resolve(null);
      }
      authReads += 1;
      // A credential key can answer null before the device finishes unlocking.
      return Promise.resolve(authReads === 1 ? null : 'access-token');
    });

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('reports a keychain that cannot answer as unreadable', async () => {
    mocks.getItemAsync.mockRejectedValue(KEYCHAIN_LOCKED);

    await adoptPushStartedActivity();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('files one report for a keychain read that failed', async () => {
    mocks.getItemAsync.mockRejectedValue(KEYCHAIN_LOCKED);

    await adoptPushStartedActivity();
    // The launch reads the keychain only when the restore asks for the stored
    // account, as it does with a live card to place.
    await restoredScope();

    // The guarded keychain module files the report for a read failure. Filing a
    // second one here would surface one failure as two issues, on every launch
    // and foreground.
    expect(mocks.reportSecureStoreFailure).toHaveBeenCalledTimes(1);
    expect(mocks.reportSecureStoreFailure.mock.calls[0]?.[0]).toBe('read');
  });

  it('reads no account and no organization selection as unreadable', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    // The user id reads, then the keychain stops answering before the scope.
    mocks.getItemAsync.mockResolvedValueOnce('user-1').mockRejectedValueOnce(KEYCHAIN_LOCKED);

    await adoptPushStartedActivity();

    // A read that failed proves nothing about the organization, so nothing is
    // adopted and no card is treated as out of scope.
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('reads no keychain for a launch that has nothing to adopt', async () => {
    // No snapshot can own a card, so nothing at launch needs the stored
    // account: the restore asks for it only when a card is live.
    await adoptPushStartedActivity();
    expect(mocks.getItemAsync).not.toHaveBeenCalled();

    await restoreStoredSessionCards();
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.restoreFollowedSessionCards).toHaveBeenCalledTimes(2);
  });

  it('reads the stored account once for a launch that can adopt', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === ACTIVE_USER_ID_KEY ? 'user-1' : null)
    );

    await adoptPushStartedActivity();
    // The restore asks for the account like it does with a live card to place.
    await restoredScope();

    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === ACTIVE_USER_ID_KEY)
    ).toHaveLength(1);
    expect(await restoredScope()).toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: null },
    });
    expect(mocks.adoptNativeActivity).toHaveBeenCalledTimes(1);
  });
});

describe('managed Live Activity restore', () => {
  beforeEach(() => {
    mocks.managed = true;
  });

  it('preserves existing cards while an incumbent or a grant is still unverified', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
  });

  it('hands off the matching snapshot and the account scope after confirmation', async () => {
    const ctx = { userId: 'managed-user', organizationId: null };
    const snapshot = { ...SNAPSHOT, scopeKey: buildOpaqueScopeKey(ctx) };
    mocks.getLastGlanceableSnapshot.mockReturnValue(snapshot);
    mocks.auth.owner = { kind: 'account', userId: ctx.userId, epoch: 3 };

    await adoptPushStartedActivity();

    expect(await restoredScope()).toMatchObject({ kind: 'account', ctx });
    expect(mocks.sweepStrayActivities).toHaveBeenCalledWith({ snapshot, ctx });
  });

  it('retires an aggregate snapshot belonging to another scope without adopting its token', async () => {
    const ctx = { userId: 'managed-user', organizationId: null };
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.auth.owner = { kind: 'account', userId: ctx.userId, epoch: 3 };

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).toHaveBeenCalledWith({ snapshot: null, ctx });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('does not sweep cards while the organization is unreadable', async () => {
    mocks.auth.owner = { kind: 'account', userId: 'managed-user', epoch: 3 };
    mocks.readOrganization.mockResolvedValueOnce({ status: 'unreadable', isCurrent: () => true });

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });

  it('ends cards on a confirmed managed sign-out even if the snapshot is unavailable', async () => {
    mocks.auth.owner = { kind: 'signedOut' };
    mocks.isGlanceableRestoreUnavailable.mockReturnValue(true);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toMatchObject({ kind: 'signedOut' });
    expect(mocks.endImmediate).toHaveBeenCalledTimes(1);
  });

  it('does not sweep for an account replaced during the organization read', async () => {
    mocks.auth.owner = { kind: 'account', userId: 'managed-user', epoch: 3 };
    mocks.readOrganization.mockImplementationOnce(async () => {
      await Promise.resolve();
      mocks.auth.owner = { kind: 'account', userId: 'another-user', epoch: 4 };
      return { status: 'value', value: null, isCurrent: () => true };
    });

    await adoptPushStartedActivity();

    expect(mocks.restoreFollowedSessionCards).not.toHaveBeenCalled();
    expect(mocks.sweepStrayActivities).not.toHaveBeenCalled();
    expect(mocks.endImmediate).not.toHaveBeenCalled();
  });
});
