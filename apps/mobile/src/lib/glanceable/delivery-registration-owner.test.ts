import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  unregister: vi.fn(),
}));

vi.mock('@/lib/auth/token-issuer', () => ({ MOBILE_USES_UTS: true }));
vi.mock('@/lib/auth/delivery-journal', () => ({
  journalDeliveryVersions: () => Promise.resolve(),
  settleDeliveryVersions: () => Promise.resolve(),
}));
vi.mock('@/lib/auth/logout-reconciliation', () => ({
  attemptLogoutReconciliation: () => Promise.resolve(),
  awaitLogoutReconciliationSettled: () => Promise.resolve(),
  hasPendingActivityUnregister: () => Promise.resolve(false),
}));
vi.mock('@/lib/auth/logout-cleanup', () => ({
  unregisterActivityTokensAndTombstone: () => Promise.resolve(),
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      registerActivityToken: { mutate: vi.fn() },
      lookupDeliveryRegistrations: { query: mocks.lookup },
      unregisterActivityToken: { mutate: mocks.unregister },
    },
  },
}));
vi.mock('expo-widgets', () => ({
  addPushToStartTokenListener: () => ({ remove: vi.fn() }),
}));
vi.mock('@/glanceable-ios/active-agents-live-activity', () => ({
  getActiveAgentsLiveActivity: () => ({ getInstances: () => [] }),
}));
vi.mock('@/glanceable-ios/session-live-activity', () => ({
  getSessionLiveActivity: () => ({ getInstances: () => [] }),
}));
vi.mock('@/glanceable-ios/session-follow-restore', () => ({
  restoreFollowedSessionCards: vi.fn(),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

/* eslint-disable import/first */
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setManagedAuthOwner } from '@/lib/auth/managed-owner';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
// Import side effect: registers the real delivery under the mocks above.
import {
  _resetDeliveryRegistrationForTests,
  _setGetDevicePushTokenForTests,
} from './delivery-registration';
import { _setSessionTokenIdentityStoreForTests } from './session-token-identity';
import { getGlanceableDelivery } from './sink-registry';
import { SESSION_TOKEN_IDENTITY_KEY } from './widget-store';
/* eslint-enable import/first */

const TOKEN = 'ExponentPushToken[device]';

function signIn(userId: string): void {
  bumpAuthEpoch();
  setManagedAuthOwner({ kind: 'account', userId, epoch: currentAuthEpoch() });
}

async function flush(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

const stored = new Map<string, string>();
const identityStore = {
  getItemAsync: (key: string) => Promise.resolve(stored.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    stored.set(key, value);
    return Promise.resolve();
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  stored.clear();
  stored.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  _setSessionTokenIdentityStoreForTests(identityStore);
  mocks.lookup.mockResolvedValue({
    expo: null,
    activity: [{ id: 'row', updatedAt: 'row-v1', token: TOKEN, sessionId: null }],
  });
  mocks.unregister.mockResolvedValue({ success: true, pendingRegistrationIds: [] });
  signIn('u1');
});

describe('a managed scope cleanup', () => {
  it('retires the observed rows as the account it started for', async () => {
    await getGlanceableDelivery().unregisterTokens('scope', Promise.resolve(TOKEN));

    expect(mocks.lookup).toHaveBeenCalledWith({ activityTokens: [TOKEN] }, { signal: undefined });
    expect(mocks.unregister).toHaveBeenCalledWith(
      { registrations: [{ id: 'row', updatedAt: 'row-v1' }] },
      { signal: undefined }
    );
  });

  it('looks up and deletes nothing as an account that signed in during its token reads', async () => {
    let deliverToken: (token: string) => void = () => undefined;
    const nativeToken = new Promise<string>(resolve => {
      deliverToken = resolve;
    });
    const cleanup = getGlanceableDelivery().unregisterTokens('scope', nativeToken);
    await flush();
    // Another account owns the process before the native token read answers.
    signIn('u2');
    deliverToken(TOKEN);
    await cleanup;

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('finds the aggregate row a previous process registered on Android', async () => {
    _setGetDevicePushTokenForTests(() => Promise.resolve(TOKEN));
    getGlanceableDelivery().registerScopeTokens(null, 'u1');
    await vi.waitFor(() => {
      expect(stored.get(SESSION_TOKEN_IDENTITY_KEY)).toContain(TOKEN);
    });
    // A cold process: nothing of the previous process is in memory, only its stores.
    _resetDeliveryRegistrationForTests();
    _setGetDevicePushTokenForTests(() => Promise.resolve(null));
    _setSessionTokenIdentityStoreForTests(identityStore);

    await getGlanceableDelivery().unregisterTokens('scope', Promise.resolve(null));

    expect(mocks.lookup).toHaveBeenCalledWith({ activityTokens: [TOKEN] }, { signal: undefined });
    expect(mocks.unregister).toHaveBeenCalledWith(
      { registrations: [{ id: 'row', updatedAt: 'row-v1' }] },
      { signal: undefined }
    );
  });
});
