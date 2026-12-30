import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type GlanceableAgentsSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';

import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { _setScopeStoreForTests, type SignedInScope } from '@/lib/glanceable/scope';
import { setProtectedDataAvailable } from '@/lib/protected-data';
import { ACTIVE_USER_ID_KEY, ORGANIZATION_STORAGE_KEY } from '@/lib/storage-keys';

import { type SessionRestoreScope, type SessionRestoreScopeReader } from './session-follow-restore';

const mocks = vi.hoisted(() => ({
  sweepStrayActivities: vi.fn(),
  adoptNativeActivity: vi.fn(),
  getLastGlanceableSnapshot: vi.fn<() => GlanceableAgentsSnapshot | null>(),
  getRestoredSignedInScope: vi.fn<() => SignedInScope | null>(),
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
vi.mock('@/lib/auth/uts-session', () => ({ hasStoredMobileGrant: mocks.hasStoredMobileGrant }));
vi.mock('@/lib/glanceable/persist', () => ({
  getLastGlanceableSnapshot: mocks.getLastGlanceableSnapshot,
  getGlanceableSnapshotForSignedInScope: mocks.getLastGlanceableSnapshot,
  getRestoredSignedInScope: mocks.getRestoredSignedInScope,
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
const ACCOUNT_PERSONAL = { kind: 'account', ctx: { userId: 'user-1', organizationId: null } };
const ACCOUNT_ORG = { kind: 'account', ctx: { userId: 'user-1', organizationId: 'org-9' } };
const FRESH = { kind: 'account', ctx: { userId: 'fresh-user', organizationId: 'fresh-org' } };
const ADOPTED_ORG = { userId: 'user-1', organizationId: 'org-9' };

/** The scope the restore would read, through the reader the call received. */
function restoredScope(): Promise<SessionRestoreScope | undefined> {
  const read = mocks.restoreFollowedSessionCards.mock.lastCall?.[0];
  if (read === undefined) {
    return Promise.resolve(undefined);
  }
  return read();
}

/** Answer stored hints with the class marker present unless a test models an unproven absence. */
function answers(
  values: Readonly<Record<string, string | null>> = {},
  { upgraded = true }: { upgraded?: boolean } = {}
): void {
  mocks.getItemAsync.mockImplementation(key => {
    if (key === WIDGET_STORE_CLASS_MARKER.key) {
      return Promise.resolve(upgraded ? WIDGET_STORE_CLASS_MARKER.value : null);
    }
    return Promise.resolve(values[key] ?? null);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getLastGlanceableSnapshot.mockReturnValue(null);
  mocks.getRestoredSignedInScope.mockReturnValue(null);
  _setScopeStoreForTests({ getItemAsync: mocks.getItemAsync });
  answers();
  mocks.hasStoredMobileGrant.mockResolvedValue(false);
  mocks.restorePersistedGlanceable.mockResolvedValue(undefined);
  setProtectedDataAvailable(true);
});

afterEach(() => {
  _setScopeStoreForTests(null);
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
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    await adoptPushStartedActivity();

    expect(mocks.sweepStrayActivities).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, ADOPTED_ORG);
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    expect(mocks.sweepStrayActivities.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.adoptNativeActivity.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );
  });

  it('adopts the push-started card while the session-card restore is still pending', async () => {
    const restore = Promise.withResolvers<undefined>();
    mocks.restoreFollowedSessionCards.mockReturnValueOnce(restore.promise);
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });

    const launch = adoptPushStartedActivity();
    await vi.waitFor(() => {
      expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, ADOPTED_ORG);
    });
    expect(mocks.restoreFollowedSessionCards).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.restoreFollowedSessionCards.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    );

    let settled = false;
    const watcher = (async () => {
      await launch;
      settled = true;
    })();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledTimes(1);

    restore.resolve(undefined);
    await launch;
    await watcher;
  });

  it('retires a card whose identity hint outlived its grant', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1' });

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
    expect(mocks.restoreFollowedSessionCards).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the followed session cards with the stored scope', async () => {
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1' });

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual(ACCOUNT_PERSONAL);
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

  it('keeps the cards when the grant is unknown while protected data is available', async () => {
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('adopts a locked device with lock-readable hints when the grant is unknown', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    setProtectedDataAvailable(false);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1', [ORGANIZATION_STORAGE_KEY]: 'org-9' });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);

    await adoptPushStartedActivity();

    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, ADOPTED_ORG);
  });

  it('treats an unproven absent identity hint as unreadable even when no grant is stored', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    answers({}, { upgraded: false });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await adoptPushStartedActivity();

    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('reports a keychain that cannot answer as unreadable', async () => {
    mocks.getItemAsync.mockRejectedValue(KEYCHAIN_LOCKED);

    await adoptPushStartedActivity();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('issues the stored context reads together before any of them settles', async () => {
    const user = Promise.withResolvers<string | null>();
    const organization = Promise.withResolvers<string | null>();
    const grant = Promise.withResolvers<boolean | undefined>();
    mocks.getItemAsync.mockImplementation((key: string) =>
      key === ACTIVE_USER_ID_KEY ? user.promise : organization.promise
    );
    mocks.hasStoredMobileGrant.mockReturnValue(grant.promise);

    await restoreStoredSessionCards();
    const pendingScope = restoredScope();

    expect(mocks.getItemAsync).toHaveBeenCalledWith(ACTIVE_USER_ID_KEY);
    expect(mocks.getItemAsync).toHaveBeenCalledWith(ORGANIZATION_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
    });
    user.resolve('user-1');
    organization.resolve('org-9');
    grant.resolve(true);

    expect(await pendingScope).toEqual(ACCOUNT_ORG);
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
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();

    await restoreStoredSessionCards();
    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();
    expect(mocks.restoreFollowedSessionCards).toHaveBeenCalledTimes(2);
  });

  it('reuses the restored signed-in scope without re-reading the identity hints', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue({
      status: 'known',
      userId: 'user-1',
      organizationId: 'org-9',
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).toHaveBeenCalledTimes(1);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, ADOPTED_ORG);
    expect(await restoredScope()).toEqual(ACCOUNT_ORG);
  });

  it('retires a card for a restored scope whose stored grant is gone', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue({
      status: 'known',
      userId: 'user-1',
      organizationId: null,
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('reuses a restored absent scope and retires cards when the grant is gone', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue({ status: 'absent' });
    mocks.hasStoredMobileGrant.mockResolvedValue(false);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'signedOut' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('treats an unavailable restored scope as unreadable without another read', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue({ status: 'unavailable' });

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.hasStoredMobileGrant).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual({ kind: 'unreadable' });
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('adopts a restored known scope under lock-readable hints while the device is locked', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue({
      status: 'known',
      userId: 'user-1',
      organizationId: 'org-9',
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(undefined);
    setProtectedDataAvailable(false);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(mocks.adoptNativeActivity).toHaveBeenCalledWith(SNAPSHOT, ADOPTED_ORG);
  });

  it('restores followed session cards from the restored scope when no snapshot is drawable', async () => {
    mocks.getRestoredSignedInScope.mockReturnValue({
      status: 'known',
      userId: 'user-1',
      organizationId: null,
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);

    await adoptPushStartedActivity();

    expect(mocks.getItemAsync).not.toHaveBeenCalled();
    expect(await restoredScope()).toEqual(ACCOUNT_PERSONAL);
    expect(mocks.adoptNativeActivity).not.toHaveBeenCalled();
  });

  it('keeps the foreground restore reading a fresh stored context', async () => {
    mocks.getRestoredSignedInScope.mockReturnValue({
      status: 'known',
      userId: 'stale-user',
      organizationId: null,
    });
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({ [ACTIVE_USER_ID_KEY]: 'fresh-user', [ORGANIZATION_STORAGE_KEY]: 'fresh-org' });

    await restoreStoredSessionCards();

    expect(await restoredScope()).toEqual(FRESH);
  });

  it('reads the stored account once for a launch that can adopt', async () => {
    mocks.getLastGlanceableSnapshot.mockReturnValue(SNAPSHOT);
    mocks.getRestoredSignedInScope.mockReturnValue(null);
    mocks.hasStoredMobileGrant.mockResolvedValue(true);
    answers({ [ACTIVE_USER_ID_KEY]: 'user-1' });

    await adoptPushStartedActivity();
    // The restore asks for the account like it does with a live card to place.
    await restoredScope();

    expect(
      mocks.getItemAsync.mock.calls.filter(([key]) => key === ACTIVE_USER_ID_KEY)
    ).toHaveLength(1);
    expect(await restoredScope()).toEqual(ACCOUNT_PERSONAL);
    expect(mocks.adoptNativeActivity).toHaveBeenCalledTimes(1);
  });
});
