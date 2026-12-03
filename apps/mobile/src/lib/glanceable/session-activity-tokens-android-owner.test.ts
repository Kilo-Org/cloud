import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setManagedAuthOwner } from '@/lib/auth/managed-owner';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';

import {
  _resetAndroidSessionTokensForTests,
  _setDevicePushTokenReaderForTests,
  registerAndroidSessionToken,
  releaseAndroidSessionToken,
  retryUnfollowedSessionReleases,
  setAndroidSessionScope,
} from './session-activity-tokens-android';
import {
  _resetSessionTokenIdentityForTests,
  _setSessionTokenIdentityStoreForTests,
} from './session-token-identity';
import { resetTokenMutationQueue } from './token-mutation-queue';
import { SESSION_TOKEN_IDENTITY_KEY } from './widget-store';

/**
 * A managed unfollow runs as the account it was made under: the owner and auth
 * epoch are captured when the release is made, and a release that cannot
 * authorize keeps the session's identity as its retry record.
 */

const mocks = vi.hoisted(() => ({
  register: vi.fn(),
  lookup: vi.fn(),
  unregister: vi.fn(),
}));

vi.mock('@/lib/auth/token-issuer', () => ({ MOBILE_USES_UTS: true }));
vi.mock('@/lib/auth/token-owner', () => ({ getAuthTokenForRequest: vi.fn() }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@/lib/auth/delivery-journal', () => ({
  journalDeliveryVersions: () => Promise.resolve(),
  settleDeliveryVersions: () => Promise.resolve(),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      registerActivityToken: { mutate: mocks.register },
      lookupDeliveryRegistrations: { query: mocks.lookup },
      unregisterActivityToken: { mutate: mocks.unregister },
    },
  },
}));
vi.mock('@/lib/auth/logout-reconciliation', () => ({
  attemptLogoutReconciliation: () => Promise.resolve(),
  awaitLogoutReconciliationSettled: () => Promise.resolve(),
  hasPendingActivityUnregister: () => Promise.resolve(false),
}));

const CTX = { userId: 'user-1', organizationId: null };
const TOKEN = 'ExponentPushToken[device]';
const ROW = { id: 'row-1', updatedAt: '1.5', token: TOKEN, sessionId: 'session-1' };

const stored = new Map<string, string>();
const identityStore = {
  getItemAsync: (key: string) => Promise.resolve(stored.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    stored.set(key, value);
    return Promise.resolve();
  },
};

function signIn(userId: string): void {
  bumpAuthEpoch();
  setManagedAuthOwner({ kind: 'account', userId, epoch: currentAuthEpoch() });
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.register.mockResolvedValue(undefined);
  mocks.lookup.mockResolvedValue({ expo: null, activity: [ROW] });
  mocks.unregister.mockResolvedValue({ success: true, pendingRegistrationIds: [] });
  stored.clear();
  stored.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  _resetAndroidSessionTokensForTests();
  _resetSessionTokenIdentityForTests();
  _setSessionTokenIdentityStoreForTests(identityStore);
  resetTokenMutationQueue();
  signIn('user-1');
  setAndroidSessionScope(CTX);
  _setDevicePushTokenReaderForTests(() => Promise.resolve(TOKEN));
  await registerAndroidSessionToken({ sessionId: 'session-1', ...CTX });
  await vi.waitFor(() => {
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY)).toContain(TOKEN);
  });
});

describe('a managed Android unfollow', () => {
  it('looks up and deletes nothing as an account that signed in after the release was made', async () => {
    const release = releaseAndroidSessionToken('session-1');
    // Another account signs in while the release reads the session identity.
    signIn('user-2');
    setAndroidSessionScope({ userId: 'user-2', organizationId: null });
    await release;

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('keeps the identity of a release that could not authorize, and the next pass retries it', async () => {
    await releaseAndroidSessionToken('session-1', null);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY)).toContain('session-1');

    await retryUnfollowedSessionReleases(CTX, () => false);

    expect(mocks.unregister).toHaveBeenCalledWith(
      { registrations: [{ id: 'row-1', updatedAt: '1.5' }] },
      { signal: undefined }
    );
    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY) ?? '').not.toContain('session-1');
    });
  });

  it('never retries a session that is followed again', async () => {
    await releaseAndroidSessionToken('session-1', null);

    await retryUnfollowedSessionReleases(CTX, sessionId => sessionId === 'session-1');

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY)).toContain('session-1');
  });

  it('retries as the account it started for, never one that signed in during its reads', async () => {
    await releaseAndroidSessionToken('session-1', null);

    const retry = retryUnfollowedSessionReleases(CTX, () => false);
    // Another account signs in while the retry reads the recorded identities.
    signIn('user-2');
    setAndroidSessionScope({ userId: 'user-2', organizationId: null });
    await retry;

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(stored.get(SESSION_TOKEN_IDENTITY_KEY)).toContain('session-1');
  });
});
