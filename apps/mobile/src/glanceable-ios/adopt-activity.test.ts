import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { type SessionRestoreScope, type SessionRestoreScopeReader } from './session-follow-restore';

const mocks = vi.hoisted(() => ({
  sweepStrayActivities: vi.fn(),
  adoptNativeActivity: vi.fn(),
  getLastGlanceableSnapshot: vi.fn<() => GlanceableAgentsSnapshot | null>(),
  restorePersistedGlanceable: vi.fn().mockResolvedValue(undefined),
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
  hasStoredMobileGrant: vi.fn<() => Promise<boolean | undefined>>(),
  restoreFollowedSessionCards: vi.fn<(read: SessionRestoreScopeReader) => Promise<void>>(),
  reportSecureStoreFailure: vi.fn(),
}));

const KEYCHAIN_LOCKED = new Error('keychain unavailable');

// The adoption hands the token to the delivery and reads the keychain; both are
// native graphs this suite never needs to run.
vi.mock('@/lib/glanceable/delivery-registration', () => ({}));
vi.mock('expo-secure-store', () => ({ getItemAsync: mocks.getItemAsync }));
vi.mock('@/lib/auth/uts-session', () => ({ hasStoredMobileGrant: mocks.hasStoredMobileGrant }));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: mocks.getLastGlanceableSnapshot,
  getGlanceableSnapshotForSignedInScope: mocks.getLastGlanceableSnapshot,
  restorePersistedGlanceable: mocks.restorePersistedGlanceable,
}));
vi.mock('./ios-sink', () => ({
  adoptNativeActivity: mocks.adoptNativeActivity,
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
  mocks.getLastGlanceableSnapshot.mockReturnValue(null);
  mocks.getItemAsync.mockResolvedValue(null);
  mocks.hasStoredMobileGrant.mockResolvedValue(false);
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
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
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

  it('retires a card whose identity hint outlived its grant', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getItemAsync.mockImplementation((key: string) =>
      Promise.resolve(key === ACTIVE_USER_ID_KEY ? 'user-1' : null)
    );

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('rebuilds the followed session cards with the stored scope', async () => {
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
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

  it('keeps the cards when a grant is stored but the identity hint is not', async () => {
    // The hint is written after the first authoritative identity read, so a
    // signed-in device can hold its grant without one.
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('keeps the cards when the grant read cannot answer', async () => {
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('reports a keychain that cannot answer as unreadable', async () => {
    mocks.getItemAsync.mockRejectedValue(KEYCHAIN_LOCKED);

    await adoptPushStartedActivity();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('issues the stored context reads together before any of them settles', async () => {
    let resolveUserId: (value: string | null) => void = () => undefined;
    let resolveOrganization: (value: string | null) => void = () => undefined;
    let resolveGrant: (value: boolean | undefined) => void = () => undefined;
    const userIdRead = new Promise<string | null>(resolve => {
      resolveUserId = resolve;
    });
    const organizationRead = new Promise<string | null>(resolve => {
      resolveOrganization = resolve;
    });
    const grantRead = new Promise<boolean | undefined>(resolve => {
      resolveGrant = resolve;
    });
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === ACTIVE_USER_ID_KEY ? userIdRead : organizationRead
    );
    mocks.hasStoredMobileGrant.mockReturnValue(grantRead);

    await restoreStoredSessionCards();
    const pendingScope = restoredScope();

    expect(mocks.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);

    resolveUserId('user-1');
    resolveOrganization('org-9');
    resolveGrant(true);

    expect(await pendingScope).toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: 'org-9' },
    });
  });

  it('files one report for a keychain read that failed', async () => {
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === ACTIVE_USER_ID_KEY ? Promise.reject(KEYCHAIN_LOCKED) : Promise.resolve(null)
    );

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

  it('reuses the restored signed-in scope without reading identity keys again', async () => {
    mocks.restorePersistedGlanceable.mockResolvedValue({
      status: 'known',
      userId: 'user-1',
      organizationId: 'org-9',
    });
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, {
      userId: 'user-1',
      organizationId: 'org-9',
    });
    expect(await restoredScope()).toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: 'org-9' },
    });
  });

  it('resolves the lazy scope reader from the restored scope without SecureStore reads', async () => {
    mocks.restorePersistedGlanceable.mockResolvedValue({
      status: 'known',
      userId: 'user-1',
      organizationId: null,
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();

    expect(await restoredScope()).toEqual({
      kind: 'account',
      ctx: { userId: 'user-1', organizationId: null },
    });
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
  });

  it('maps an unavailable restored scope to unreadable without a grant read', async () => {
    mocks.restorePersistedGlanceable.mockResolvedValue({ status: 'unavailable' });
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);

    await adoptPushStartedActivity();

    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('maps an absent restored scope to signed out only when no grant remains', async () => {
    mocks.restorePersistedGlanceable.mockResolvedValue({ status: 'absent' });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
  });

  it('keeps cards for an absent restored scope that still holds a grant', async () => {
    mocks.restorePersistedGlanceable.mockResolvedValue({ status: 'absent' });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
  });

  it('reads the stored account once for a launch that can adopt', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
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
