/* eslint-disable max-lines -- the retry batching, session queue, and release protocols share one mock set */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { WIDGET_STORE_CLASS_MARKER } from '@/lib/auth/secure-store-gated';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  attemptLogoutReconciliation,
  awaitLogoutReconciliationSettled,
  hasPendingActivityUnregister,
} from '@/lib/auth/logout-reconciliation';

import {
  _androidSessionGenerationCountForTests,
  _resetAndroidSessionTokensForTests,
  _setDevicePushTokenReaderForTests,
  androidSessionActivityTokens,
  isAndroidSessionTokenPending,
  registerAndroidSessionToken,
  registerAndroidSessionTokens,
  releaseAndroidSessionScope,
  releaseAndroidSessionToken,
  releaseAndroidSessionTokens,
  retryAndroidSessionTokens,
  setAndroidSessionScope,
} from './session-activity-tokens-android';
import {
  _resetSessionTokenIdentityForTests,
  _setSessionTokenIdentityStoreForTests,
  readSessionTokenIdentity,
} from './session-token-identity';
import { _resetUnregisterSessionForTests } from './unregister-session';
import { enqueueTokenMutation, resetTokenMutationQueue } from './token-mutation-queue';

const mocks = vi.hoisted(() => ({
  register: vi.fn<
    (input: Record<string, unknown>) => Promise<{
      success: boolean;
      registration?: { id: string; updatedAt: string };
    }>
  >(),
  unregister: vi.fn<
    (input: Record<string, unknown>) => Promise<{
      success: boolean;
      pendingRegistrationIds?: string[];
    }>
  >(),
  lookup: vi.fn(),
  deviceToken: 'ExponentPushToken[device]' as string | null,
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    user: {
      registerActivityToken: { mutate: mocks.register },
      unregisterActivityToken: { mutate: mocks.unregister },
      lookupDeliveryRegistrations: { query: mocks.lookup },
    },
  },
}));

vi.mock('@/lib/auth/logout-reconciliation', () => ({
  attemptLogoutReconciliation: vi.fn(async () => {
    await Promise.resolve();
  }),
  awaitLogoutReconciliationSettled: vi.fn(async () => {
    await Promise.resolve();
  }),
  hasPendingActivityUnregister: vi.fn(async () => {
    await Promise.resolve();
    return false;
  }),
}));

// A delete mints its authorization from the grant, which a Node test has none of.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: () => Promise.resolve('auth-token') }));

const CTX = { userId: 'user-1', organizationId: null };
const FOLLOW = { sessionId: 'session-1', ...CTX };

const identityStorage = new Map<string, string>();
const identityStore = {
  getItemAsync: (key: string) => Promise.resolve(identityStorage.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    identityStorage.set(key, value);
    return Promise.resolve();
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deviceToken = 'ExponentPushToken[device]';
  mocks.register.mockResolvedValue({ success: true });
  mocks.unregister.mockResolvedValue({ success: true });
  mocks.lookup.mockImplementation(async ({ activityTokens }: { activityTokens: string[] }) => {
    await Promise.resolve();
    const activity = activityTokens.map(token => {
      const registered = mocks.register.mock.calls
        .map(([input]) => input)
        .find(input => input.token === token);
      let sessionId: string | null = 'session-9';
      if (registered !== undefined) {
        sessionId = typeof registered.sessionId === 'string' ? registered.sessionId : null;
      }
      return { id: `reg:${token}:${sessionId ?? ''}`, updatedAt: '1', token, sessionId };
    });
    return { expo: null, activity };
  });
  identityStorage.clear();
  identityStorage.set(WIDGET_STORE_CLASS_MARKER.key, WIDGET_STORE_CLASS_MARKER.value);
  _resetSessionTokenIdentityForTests();
  _setSessionTokenIdentityStoreForTests(identityStore);
  _resetAndroidSessionTokensForTests();
  _resetUnregisterSessionForTests();
  resetTokenMutationQueue();
  setAndroidSessionScope(CTX);
  _setDevicePushTokenReaderForTests(async () => {
    await Promise.resolve();
    return mocks.deviceToken;
  });
});

describe('registerAndroidSessionToken', () => {
  it('registers the device token for the followed session', async () => {
    await registerAndroidSessionToken(FOLLOW);

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('keeps a failed registration pending and lands it on the next retry', async () => {
    mocks.register.mockRejectedValueOnce(new Error('Request timed out after 15000ms'));

    await registerAndroidSessionToken(FOLLOW);
    // The upsert may have landed before the timeout: its token is recorded for cleanup.
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(true);
    mocks.lookup.mockResolvedValueOnce({ expo: null, activity: [] });

    await retryAndroidSessionTokens();

    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);

    // A landed registration is not sent again.
    await retryAndroidSessionTokens();
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });

  it('keeps the follow pending while the device token cannot be read', async () => {
    mocks.deviceToken = null;
    await registerAndroidSessionToken(FOLLOW);
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);

    mocks.deviceToken = 'ExponentPushToken[device]';
    await retryAndroidSessionTokens();
    expect(mocks.register).toHaveBeenCalledTimes(1);
  });

  it('drops a follow made before a sign-in or sign-out instead of registering it', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);
    bumpAuthEpoch();

    await retryAndroidSessionTokens();

    expect(mocks.register).toHaveBeenCalledTimes(1);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('does not register a follow released while its attempt waited', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);

    await releaseAndroidSessionToken('session-1');
    await retryAndroidSessionTokens();

    expect(mocks.register).toHaveBeenCalledTimes(1);
  });
});

describe('registerAndroidSessionTokens', () => {
  it('shares one token lookup and reconciliation check across restored sessions', async () => {
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(() => {
      tokenReads += 1;
      return Promise.resolve(mocks.deviceToken);
    });
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
      { ...FOLLOW, sessionId: 'session-3' },
    ]);

    expect(tokenReads).toBe(1);
    expect(attemptLogoutReconciliation).toHaveBeenCalledTimes(1);
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(1);
    // One batch check, plus the post-lookup revalidation of the active user.
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(2);
    expect(mocks.register).toHaveBeenCalledTimes(3);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(isAndroidSessionTokenPending('session-3')).toBe(false);
  });

  it('coalesces concurrent single registrations into one token read and one logout check', async () => {
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(async () => {
      await Promise.resolve();
      tokenReads += 1;
      return mocks.deviceToken;
    });
    vi.clearAllMocks();

    await Promise.all(
      ['session-1', 'session-2', 'session-3'].map(sessionId =>
        registerAndroidSessionToken({ ...FOLLOW, sessionId })
      )
    );

    expect(tokenReads).toBe(1);
    expect(attemptLogoutReconciliation).toHaveBeenCalledTimes(1);
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(1);
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(1);
    expect(mocks.register).toHaveBeenCalledTimes(3);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(isAndroidSessionTokenPending('session-3')).toBe(false);
  });

  it('shares the single-flight lookups across overlapping retry waves', async () => {
    mocks.register.mockRejectedValue(new Error('offline'));
    await Promise.all(
      ['session-1', 'session-2', 'session-3'].map(sessionId =>
        registerAndroidSessionToken({ ...FOLLOW, sessionId })
      )
    );
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(async () => {
      await Promise.resolve();
      tokenReads += 1;
      return mocks.deviceToken;
    });
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });

    await Promise.all([retryAndroidSessionTokens(), retryAndroidSessionTokens()]);

    expect(tokenReads).toBe(1);
    expect(attemptLogoutReconciliation).toHaveBeenCalledTimes(1);
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(1);
    // The shared batch check plus one post-lookup revalidation per retry wave.
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(3);
    expect(mocks.register).toHaveBeenCalledTimes(3);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(isAndroidSessionTokenPending('session-3')).toBe(false);
  });

  it('bypasses an old-epoch check without clearing the new epoch entry', async () => {
    const oldSettlement = Promise.withResolvers<undefined>();
    const newSettlement = Promise.withResolvers<undefined>();
    vi.mocked(awaitLogoutReconciliationSettled)
      .mockImplementationOnce(async () => {
        await oldSettlement.promise;
      })
      .mockImplementationOnce(async () => {
        await newSettlement.promise;
      });

    const oldFollow = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await vi.waitFor(() => {
      expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(1);
    });
    bumpAuthEpoch();
    setAndroidSessionScope(CTX);

    const newFollows = Promise.all([
      registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' }),
      registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-3' }),
    ]);
    await vi.waitFor(() => {
      expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(2);
    });

    oldSettlement.resolve(undefined);
    await oldFollow;
    // The old check returns without touching the tombstone store.
    expect(hasPendingActivityUnregister).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);

    // The new epoch still shares its own in-flight entry after the old one settled.
    const thirdFollow = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-4' });
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(2);

    newSettlement.resolve(undefined);
    await Promise.all([newFollows, thirdFollow]);

    expect(attemptLogoutReconciliation).toHaveBeenCalledTimes(2);
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(2);
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(1);
    expect(mocks.register).toHaveBeenCalledTimes(3);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(isAndroidSessionTokenPending('session-3')).toBe(false);
    expect(isAndroidSessionTokenPending('session-4')).toBe(false);
  });

  it('clears the check slot after a rejection so the next retry succeeds', async () => {
    vi.mocked(awaitLogoutReconciliationSettled).mockRejectedValueOnce(new Error('locked'));
    await Promise.all([
      registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' }),
      registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' }),
    ]);

    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(isAndroidSessionTokenPending('session-2')).toBe(true);
    expect(mocks.register).not.toHaveBeenCalled();

    vi.mocked(hasPendingActivityUnregister).mockRejectedValueOnce(new Error('locked'));
    await retryAndroidSessionTokens();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(isAndroidSessionTokenPending('session-2')).toBe(true);
    expect(mocks.register).not.toHaveBeenCalled();

    await retryAndroidSessionTokens();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });

  it('does nothing for an empty list or while sign-out is active', async () => {
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(() => {
      tokenReads += 1;
      return Promise.resolve(mocks.deviceToken);
    });
    vi.clearAllMocks();

    await registerAndroidSessionTokens([]);
    setSignOutActive(true);
    try {
      await registerAndroidSessionTokens([FOLLOW]);
    } finally {
      setSignOutActive(false);
    }

    expect(tokenReads).toBe(0);
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });
});

describe('retryAndroidSessionTokens batching', () => {
  it('reads the device token and checks logout reconciliation once for a batch of pending follows', async () => {
    mocks.register.mockRejectedValue(new Error('offline'));
    await Promise.all(
      ['session-1', 'session-2', 'session-3'].map(sessionId =>
        registerAndroidSessionToken({ ...FOLLOW, sessionId })
      )
    );
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(() => {
      tokenReads += 1;
      return Promise.resolve(mocks.deviceToken);
    });

    await retryAndroidSessionTokens();

    expect(tokenReads).toBe(1);
    expect(attemptLogoutReconciliation).toHaveBeenCalledTimes(1);
    expect(awaitLogoutReconciliationSettled).toHaveBeenCalledTimes(1);
    // One batch check, plus the post-lookup revalidation of the active user.
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(2);
    expect(mocks.register).toHaveBeenCalledTimes(3);
  });

  it('prunes stale follows without reading the device token or checking logout reconciliation', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);
    expect(_androidSessionGenerationCountForTests()).toBe(1);
    bumpAuthEpoch();
    let tokenReads = 0;
    _setDevicePushTokenReaderForTests(() => {
      tokenReads += 1;
      return Promise.resolve(mocks.deviceToken);
    });
    vi.clearAllMocks();

    await retryAndroidSessionTokens();

    expect(tokenReads).toBe(0);
    expect(attemptLogoutReconciliation).not.toHaveBeenCalled();
    expect(awaitLogoutReconciliationSettled).not.toHaveBeenCalled();
    expect(hasPendingActivityUnregister).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('drops a follow that left the scope while the batch token was read without reconciling', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);
    const tokenGate = Promise.withResolvers<string | null>();
    _setDevicePushTokenReaderForTests(() => tokenGate.promise);
    vi.clearAllMocks();

    const retry = retryAndroidSessionTokens();
    bumpAuthEpoch();
    tokenGate.resolve(mocks.deviceToken);
    await retry;

    expect(attemptLogoutReconciliation).not.toHaveBeenCalled();
    expect(awaitLogoutReconciliationSettled).not.toHaveBeenCalled();
    expect(hasPendingActivityUnregister).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('keeps follows pending instead of rejecting when a batch lookup fails', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);
    vi.mocked(awaitLogoutReconciliationSettled).mockRejectedValueOnce(new Error('locked'));

    await expect(retryAndroidSessionTokens()).resolves.toBeUndefined();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(_androidSessionGenerationCountForTests()).toBe(1);

    vi.mocked(hasPendingActivityUnregister).mockRejectedValueOnce(new Error('locked'));
    await expect(retryAndroidSessionTokens()).resolves.toBeUndefined();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(mocks.register).toHaveBeenCalledTimes(1);

    mocks.register.mockResolvedValue({ success: true });
    mocks.lookup.mockResolvedValueOnce({ expo: null, activity: [] });
    await retryAndroidSessionTokens();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });

  it('claims existing rows from a cold restore with one lookup instead of per-session upserts', async () => {
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: 'session-1',
        },
        {
          id: 'reg:ExponentPushToken[device]:session-2',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: 'session-2',
        },
        {
          id: 'reg:ExponentPushToken[device]:',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: null,
        },
      ],
    });

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);

    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: [mocks.deviceToken],
    });
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(true);
  });

  it('upserts only the sessions missing from the cold-restore lookup', async () => {
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: 'session-1',
        },
        {
          id: 'reg:ExponentPushToken[rotated]:session-2',
          updatedAt: '1',
          token: 'ExponentPushToken[rotated]',
          sessionId: 'session-2',
        },
        {
          id: 'reg:ExponentPushToken[device]:',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: null,
        },
      ],
    });

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);

    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: [mocks.deviceToken],
    });
    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-2',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });

  it('falls back to per-session upserts when the cold-restore lookup fails', async () => {
    mocks.lookup.mockRejectedValueOnce(new Error('offline'));

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);

    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });

  it('skips the cold-restore lookup while a pending unregister blocks registration', async () => {
    vi.mocked(hasPendingActivityUnregister).mockResolvedValueOnce(true);

    await registerAndroidSessionTokens([FOLLOW]);

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.register).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
  });

  it('waits for an in-flight delete before a cold-restore lookup can claim the session', async () => {
    mocks.register.mockResolvedValueOnce({
      success: true,
      registration: { id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' },
    });
    await registerAndroidSessionToken(FOLLOW);
    mocks.register.mockClear();
    mocks.lookup.mockResolvedValueOnce({ expo: null, activity: [] });
    const deleteGate = Promise.withResolvers<{ success: boolean }>();
    mocks.unregister.mockReturnValueOnce(deleteGate.promise);

    const release = releaseAndroidSessionToken('session-1');
    await vi.waitFor(() => {
      expect(mocks.unregister).toHaveBeenCalledTimes(1);
    });
    const refollow = registerAndroidSessionTokens([FOLLOW]);
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });

    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(mocks.lookup).not.toHaveBeenCalled();

    deleteGate.resolve({ success: true });
    await Promise.all([release, refollow]);

    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('does not deadlock with a scope teardown waiting on the lookup barrier', async () => {
    const lookupGate = Promise.withResolvers<{
      expo: null;
      activity: {
        id: string;
        updatedAt: string;
        token: string;
        sessionId: string;
      }[];
    }>();
    mocks.lookup.mockReturnValueOnce(lookupGate.promise);
    let teardown: Promise<void> | null = null;
    const pendingMock = vi.mocked(hasPendingActivityUnregister);
    pendingMock.mockResolvedValueOnce(false);
    pendingMock.mockImplementationOnce(async () => {
      await teardown;
      return false;
    });

    const register = registerAndroidSessionTokens([FOLLOW]);
    await vi.waitFor(() => {
      expect(mocks.lookup).toHaveBeenCalledTimes(1);
    });
    releaseAndroidSessionScope();
    teardown = releaseAndroidSessionTokens(['session-1']);
    lookupGate.resolve({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken ?? '',
          sessionId: 'session-1',
        },
      ],
    });
    await Promise.all([register, teardown]);

    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('propagates a pending unregister that appears when the lookup matches no rows', async () => {
    const pendingMock = vi.mocked(hasPendingActivityUnregister);
    pendingMock.mockResolvedValueOnce(false);
    pendingMock.mockResolvedValueOnce(true);
    const lookupGate = Promise.withResolvers<{ expo: null; activity: [] }>();
    mocks.lookup.mockReturnValueOnce(lookupGate.promise);

    const register = registerAndroidSessionTokens([FOLLOW]);
    await vi.waitFor(() => {
      expect(mocks.lookup).toHaveBeenCalledTimes(1);
    });
    lookupGate.resolve({ expo: null, activity: [] });
    await register;

    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it('does not claim a cold-restore row when another token mutation ran before the claim', async () => {
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken,
          sessionId: 'session-1',
        },
      ],
    });
    const pendingMock = vi.mocked(hasPendingActivityUnregister);
    pendingMock.mockResolvedValueOnce(false);
    pendingMock.mockImplementationOnce(async () => {
      await enqueueTokenMutation(async () => {
        await Promise.resolve();
      });
      return false;
    });

    await registerAndroidSessionTokens([FOLLOW]);

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('does not claim a cold-restore row when a sync-throwing mutation settled right after the lookup', async () => {
    const lookupGate = Promise.withResolvers<{
      expo: null;
      activity: {
        id: string;
        updatedAt: string;
        token: string;
        sessionId: string;
      }[];
    }>();
    mocks.lookup.mockReturnValueOnce(lookupGate.promise);

    const register = registerAndroidSessionTokens([FOLLOW]);
    await vi.waitFor(() => {
      expect(mocks.lookup).toHaveBeenCalledTimes(1);
    });
    const queued = enqueueTokenMutation(() => {
      throw new Error('sync mutation');
    });
    const queuedRejection = expect(queued).rejects.toThrow('sync mutation');
    lookupGate.resolve({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken ?? '',
          sessionId: 'session-1',
        },
      ],
    });
    await Promise.all([register, queuedRejection]);

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('keeps the session pending when a pending unregister appears during the lookup', async () => {
    const pendingMock = vi.mocked(hasPendingActivityUnregister);
    pendingMock.mockResolvedValueOnce(false);
    pendingMock.mockResolvedValueOnce(true);
    const lookupGate = Promise.withResolvers<{
      expo: null;
      activity: {
        id: string;
        updatedAt: string;
        token: string;
        sessionId: string;
      }[];
    }>();
    mocks.lookup.mockReturnValueOnce(lookupGate.promise);

    const register = registerAndroidSessionTokens([FOLLOW]);
    await vi.waitFor(() => {
      expect(mocks.lookup).toHaveBeenCalledTimes(1);
    });
    lookupGate.resolve({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: mocks.deviceToken ?? '',
          sessionId: 'session-1',
        },
      ],
    });
    await register;

    expect(isAndroidSessionTokenPending('session-1')).toBe(true);
    expect(mocks.register).not.toHaveBeenCalled();
  });

  it('registers unrelated followed sessions without waiting for each other', async () => {
    const gate = Promise.withResolvers<{ success: boolean }>();
    mocks.register.mockReturnValueOnce(gate.promise);
    const first = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await vi.waitFor(() => {
      expect(mocks.register).toHaveBeenCalledTimes(1);
    });
    const second = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' });
    await vi.waitFor(() => {
      expect(mocks.register).toHaveBeenCalledTimes(2);
    });
    gate.resolve({ success: true });
    await Promise.all([first, second]);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });
});

describe('enqueueTokenMutation', () => {
  it('keeps keyed mutations FIFO while an unkeyed mutation acts as a global barrier', async () => {
    const events: string[] = [];
    const firstGate = Promise.withResolvers<undefined>();
    const globalGate = Promise.withResolvers<undefined>();
    const first = enqueueTokenMutation(async () => {
      events.push('first:start');
      await firstGate.promise;
      events.push('first:end');
    }, 'android-session:session-1');
    await vi.waitFor(() => {
      expect(events).toEqual(['first:start']);
    });
    const global = enqueueTokenMutation(async () => {
      events.push('global:start');
      await globalGate.promise;
      events.push('global:end');
    });
    const second = enqueueTokenMutation(() => {
      events.push('second:start');
      return Promise.resolve();
    }, 'android-session:session-2');
    const sameKey = enqueueTokenMutation(() => {
      events.push('same:start');
      return Promise.resolve();
    }, 'android-session:session-1');

    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    expect(events).toEqual(['first:start']);

    firstGate.resolve(undefined);
    await vi.waitFor(() => {
      expect(events).toEqual(['first:start', 'first:end', 'global:start']);
    });
    expect(events).not.toContain('second:start');
    expect(events).not.toContain('same:start');

    globalGate.resolve(undefined);
    await Promise.all([first, global, second, sameKey]);
    expect(events).toEqual([
      'first:start',
      'first:end',
      'global:start',
      'global:end',
      'second:start',
      'same:start',
    ]);
  });

  it('cleans up a keyed gate after a rejection so later mutations still run', async () => {
    const events: string[] = [];
    const failed = enqueueTokenMutation(async () => {
      events.push('failed');
      await Promise.resolve();
      throw new Error('broken');
    }, 'android-session:session-1');
    const queued = enqueueTokenMutation(() => {
      events.push('queued');
      return Promise.resolve('ok');
    }, 'android-session:session-1');

    await expect(failed).rejects.toThrow('broken');
    await expect(queued).resolves.toBe('ok');

    await expect(
      enqueueTokenMutation(() => Promise.resolve('later'), 'android-session:session-1')
    ).resolves.toBe('later');
    expect(events).toEqual(['failed', 'queued']);
  });

  it('cleans up the global barrier after a rejection so later mutations still run', async () => {
    const events: string[] = [];
    const failed = enqueueTokenMutation(async () => {
      events.push('failed');
      await Promise.resolve();
      throw new Error('broken');
    });
    const queued = enqueueTokenMutation(() => {
      events.push('queued');
      return Promise.resolve('ok');
    }, 'android-session:session-1');

    await expect(failed).rejects.toThrow('broken');
    await expect(queued).resolves.toBe('ok');

    await expect(enqueueTokenMutation(() => Promise.resolve('later'))).resolves.toBe('later');
    expect(events).toEqual(['failed', 'queued']);
  });
});

describe('a release while the registration is in flight', () => {
  it('does not claim the row it deleted, so a re-follow upserts it again', async () => {
    const { promise: upsert, resolve: answer } = Promise.withResolvers<{ success: boolean }>();
    mocks.register.mockReturnValueOnce(upsert);

    const first = registerAndroidSessionToken(FOLLOW);
    await vi.waitFor(() => {
      expect(mocks.register).toHaveBeenCalledTimes(1);
    });
    // Unfollow while the upsert is on the wire: its delete queues behind it.
    const release = releaseAndroidSessionToken('session-1');
    // Follow again before the first upsert answers.
    const second = registerAndroidSessionToken(FOLLOW);
    answer({ success: true });
    await Promise.all([first, release, second]);

    // The re-follow is the later call, so the release's delete is superseded
    // and the re-follow upserts its own row: the row exists at the end, and
    // nothing was deleted after the last upsert.
    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('leaves no row claimed when nothing follows the session afterwards', async () => {
    const { promise: upsert, resolve: answer } = Promise.withResolvers<{ success: boolean }>();
    mocks.register.mockReturnValueOnce(upsert);
    const first = registerAndroidSessionToken(FOLLOW);
    await vi.waitFor(() => {
      expect(mocks.register).toHaveBeenCalledTimes(1);
    });
    const release = releaseAndroidSessionToken('session-1');
    answer({ success: true });
    await Promise.all([first, release]);

    // A later follow must upsert: the row was deleted after the first upsert.
    await registerAndroidSessionToken(FOLLOW);
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });
});

describe('a release and a re-follow commute: the later call wins', () => {
  /** A device-token reader whose first read waits for `open()`; later reads answer at once. */
  function slowFirstTokenRead(): { open: () => void } {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    let first = true;
    _setDevicePushTokenReaderForTests(async () => {
      if (first) {
        first = false;
        await promise;
      }
      return mocks.deviceToken;
    });
    return {
      open: () => {
        resolve(undefined);
      },
    };
  }

  it('a re-follow whose upsert runs before the release delete keeps the row', async () => {
    // A fresh process knows no token, so the release must read the device
    // token first; the re-follow's upsert overtakes it in the FIFO.
    const read = slowFirstTokenRead();
    const release = releaseAndroidSessionToken('session-1');
    await registerAndroidSessionToken(FOLLOW);
    expect(mocks.register).toHaveBeenCalledTimes(1);

    read.open();
    await release;

    // The superseded delete must not remove the row the re-follow holds.
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    // The row is still claimed: another retry sends nothing.
    await retryAndroidSessionTokens();
    expect(mocks.register).toHaveBeenCalledTimes(1);
  });

  it('a release made after the re-follow still deletes the row', async () => {
    const read = slowFirstTokenRead();
    const firstRelease = releaseAndroidSessionToken('session-1');
    await registerAndroidSessionToken(FOLLOW);
    // The user unfollows again: this release is now the latest call.
    await releaseAndroidSessionToken('session-1');
    read.open();
    await firstRelease;

    expect(mocks.register).toHaveBeenCalledTimes(1);
    // Only the latest release deletes; the superseded first one does nothing.
    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' }],
    });
    const upsertAt = mocks.register.mock.invocationCallOrder[0] ?? 0;
    const deleteAt = mocks.unregister.mock.invocationCallOrder[0] ?? 0;
    expect(deleteAt).toBeGreaterThan(upsertAt);

    // Nothing claims the deleted row: a later follow upserts it again.
    await registerAndroidSessionToken(FOLLOW);
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });

  it('a release queued ahead of a re-follow does not delete the row the re-follow then holds', async () => {
    // The release reads its token at once (the row is claimed), so its delete
    // is queued first; the re-follow still wins because it was called later.
    await registerAndroidSessionToken(FOLLOW);
    const release = releaseAndroidSessionToken('session-1');
    const refollow = registerAndroidSessionToken(FOLLOW);
    await Promise.all([release, refollow]);

    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(mocks.register).toHaveBeenCalledTimes(2);
  });
});

describe('the per-session generation map', () => {
  const follow = (sessionId: string) => ({ ...FOLLOW, sessionId });

  it('does not grow after follow and unfollow cycles', async () => {
    // One cycle per session, run together: each follows, then unfollows.
    await Promise.all(
      ['session-1', 'session-2', 'session-3'].map(async sessionId => {
        await registerAndroidSessionToken(follow(sessionId));
        await releaseAndroidSessionToken(sessionId);
      })
    );
    // A follow that stays followed, and an unfollow of a session never followed.
    await registerAndroidSessionToken(follow('session-4'));
    await releaseAndroidSessionToken('session-5');

    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('keeps the entry while a pending follow or a release delete still needs it', async () => {
    mocks.register.mockRejectedValueOnce(new Error('offline'));
    await registerAndroidSessionToken(FOLLOW);
    expect(_androidSessionGenerationCountForTests()).toBe(1);

    await retryAndroidSessionTokens();
    expect(_androidSessionGenerationCountForTests()).toBe(0);

    const { promise, resolve } = Promise.withResolvers<undefined>();
    _setDevicePushTokenReaderForTests(async () => {
      await promise;
      return mocks.deviceToken;
    });
    const release = releaseAndroidSessionToken('session-9');
    expect(_androidSessionGenerationCountForTests()).toBe(1);
    resolve(undefined);
    await release;
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('is not pruned under a release whose delete still waits in the FIFO', async () => {
    // The release is the later call, so its delete must run. The registration
    // that was on the wire finishes first and prunes what it can; pruning the
    // release's generation then would make its delete look superseded.
    const { promise: upsert, resolve: answer } = Promise.withResolvers<{ success: boolean }>();
    mocks.register.mockReturnValueOnce(upsert);
    const first = registerAndroidSessionToken(FOLLOW);
    await vi.waitFor(() => {
      expect(mocks.register).toHaveBeenCalledTimes(1);
    });
    // The release's own token read waits, so the registration settles (and
    // prunes) before the release queues its delete.
    const { promise: tokenRead, resolve: openTokenRead } = Promise.withResolvers<undefined>();
    _setDevicePushTokenReaderForTests(async () => {
      await tokenRead;
      return mocks.deviceToken;
    });
    const release = releaseAndroidSessionToken('session-1');
    answer({ success: true });
    await first;
    openTokenRead(undefined);
    await release;

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' }],
    });
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('still lets the later call win after the entry was pruned', async () => {
    // One full cycle prunes the entry.
    await registerAndroidSessionToken(FOLLOW);
    await releaseAndroidSessionToken('session-1');
    expect(_androidSessionGenerationCountForTests()).toBe(0);
    mocks.register.mockClear();
    mocks.unregister.mockClear();

    // Then the race again: a release whose token read lets a re-follow's
    // upsert overtake its delete must not delete the re-follow's row.
    const { promise, resolve } = Promise.withResolvers<undefined>();
    let first = true;
    _setDevicePushTokenReaderForTests(async () => {
      if (first) {
        first = false;
        await promise;
      }
      return mocks.deviceToken;
    });
    const release = releaseAndroidSessionToken('session-1');
    await registerAndroidSessionToken(FOLLOW);
    resolve(undefined);
    await release;

    expect(mocks.register).toHaveBeenCalledTimes(1);
    expect(mocks.unregister).not.toHaveBeenCalled();
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });
});

describe('releaseAndroidSessionToken', () => {
  it('deletes only that session row, with the token the server accepted', async () => {
    await registerAndroidSessionToken(FOLLOW);

    await releaseAndroidSessionToken('session-1');

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' }],
    });
  });

  it('reads the device token when this process never registered the session', async () => {
    // A fresh headless process: a dismissal or a push for an unfollowed session.
    await releaseAndroidSessionToken('session-9');

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-9', updatedAt: '1' }],
    });
  });
});

describe('releaseAndroidSessionTokens', () => {
  it('reads the fallback device token once when several sessions have no identity', async () => {
    let reads = 0;
    const tokenGate = Promise.withResolvers<string | null>();
    _setDevicePushTokenReaderForTests(() => {
      reads += 1;
      return tokenGate.promise;
    });
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[rotated]:session-1',
          updatedAt: '1',
          token: 'ExponentPushToken[rotated]',
          sessionId: 'session-1',
        },
        {
          id: 'reg:ExponentPushToken[rotated]:session-2',
          updatedAt: '1',
          token: 'ExponentPushToken[rotated]',
          sessionId: 'session-2',
        },
      ],
    });

    const release = releaseAndroidSessionTokens(['session-1', 'session-2']);
    expect(reads).toBe(1);
    tokenGate.resolve('ExponentPushToken[rotated]');
    await release;

    expect(reads).toBe(1);
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: ['ExponentPushToken[rotated]'],
    });
  });

  it('does not leak a rejected fallback token read when identities are already recorded', async () => {
    await registerAndroidSessionTokens([FOLLOW]);
    releaseAndroidSessionScope();
    mocks.unregister.mockClear();
    _setDevicePushTokenReaderForTests(() => Promise.reject(new Error('token read failed')));

    await releaseAndroidSessionTokens(['session-1']);

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' }],
    });
    await expect(readSessionTokenIdentity('session-1', CTX)).resolves.toBeNull();
  });

  it('keeps identities when the auth epoch changes before the delete runs', async () => {
    await registerAndroidSessionToken(FOLLOW);
    mocks.unregister.mockClear();
    const gate = Promise.withResolvers<undefined>();
    const blocker = enqueueTokenMutation(async () => {
      await gate.promise;
    });

    const release = releaseAndroidSessionTokens(['session-1']);
    bumpAuthEpoch();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    gate.resolve(undefined);
    await blocker;
    await release;

    expect(mocks.unregister).not.toHaveBeenCalled();
    await expect(readSessionTokenIdentity('session-1', CTX)).resolves.not.toBeNull();
  });

  it('keeps identities when the scope changes before the delete runs', async () => {
    await registerAndroidSessionToken(FOLLOW);
    mocks.unregister.mockClear();
    const gate = Promise.withResolvers<undefined>();
    const blocker = enqueueTokenMutation(async () => {
      await gate.promise;
    });

    const release = releaseAndroidSessionTokens(['session-1']);
    releaseAndroidSessionScope();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
    gate.resolve(undefined);
    await blocker;
    await release;

    expect(mocks.unregister).not.toHaveBeenCalled();
    await expect(readSessionTokenIdentity('session-1', CTX)).resolves.not.toBeNull();
  });
  it('deletes several sessions with one lookup and one mutation, leaving other rows alone', async () => {
    await Promise.all(
      ['session-1', 'session-2', 'session-3'].map(sessionId =>
        registerAndroidSessionToken({ ...FOLLOW, sessionId })
      )
    );
    mocks.lookup.mockClear();
    mocks.unregister.mockClear();
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-1',
        },
        {
          id: 'reg:ExponentPushToken[device]:session-2',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-2',
        },
        {
          id: 'reg:ExponentPushToken[device]:session-3',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-3',
        },
        {
          id: 'reg:ExponentPushToken[device]:session-9',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-9',
        },
        {
          id: 'reg:ExponentPushToken[device]:',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: null,
        },
      ],
    });

    await releaseAndroidSessionTokens(['session-1', 'session-2', 'session-3']);

    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: ['ExponentPushToken[device]'],
    });
    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' },
        { id: 'reg:ExponentPushToken[device]:session-2', updatedAt: '1' },
        { id: 'reg:ExponentPushToken[device]:session-3', updatedAt: '1' },
      ],
    });
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('forgets only the sessions whose rows were confirmed retired', async () => {
    const sessionIds = ['session-1', 'session-2', 'session-3'];
    await registerAndroidSessionTokens(sessionIds.map(sessionId => ({ ...FOLLOW, sessionId })));
    mocks.unregister.mockClear();
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: sessionIds.map(sessionId => ({
        id: `reg:ExponentPushToken[device]:${sessionId}`,
        updatedAt: '1',
        token: 'ExponentPushToken[device]',
        sessionId,
      })),
    });
    mocks.unregister.mockResolvedValueOnce({
      success: false,
      pendingRegistrationIds: ['reg:ExponentPushToken[device]:session-1'],
    });

    await releaseAndroidSessionTokens(sessionIds);

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: sessionIds.map(sessionId => ({
        id: `reg:ExponentPushToken[device]:${sessionId}`,
        updatedAt: '1',
      })),
    });
    await expect(readSessionTokenIdentity('session-1', CTX)).resolves.not.toBeNull();
    await expect(readSessionTokenIdentity('session-2', CTX)).resolves.toBeNull();
    await expect(readSessionTokenIdentity('session-3', CTX)).resolves.toBeNull();
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(true);
    expect(_androidSessionGenerationCountForTests()).toBe(0);
  });

  it('skips deleting a session re-followed while the batched release prepared', async () => {
    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);
    mocks.lookup.mockClear();
    mocks.unregister.mockClear();
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:ExponentPushToken[device]:session-1',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-1',
        },
        {
          id: 'reg:ExponentPushToken[device]:session-2',
          updatedAt: '1',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-2',
        },
      ],
    });

    const release = releaseAndroidSessionTokens(['session-1', 'session-2']);
    const refollow = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await Promise.all([release, refollow]);

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-2', updatedAt: '1' }],
    });
    await expect(readSessionTokenIdentity('session-1', CTX)).resolves.not.toBeNull();
    await expect(readSessionTokenIdentity('session-2', CTX)).resolves.toBeNull();
    expect(mocks.register).toHaveBeenCalledTimes(3);
  });
});
