/* eslint-disable max-lines -- the retry batching, session queue, and release protocols share one mock set */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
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
  releaseAndroidSessionToken,
  releaseAndroidSessionTokens,
  retryAndroidSessionTokens,
  setAndroidSessionScope,
} from './session-activity-tokens-android';
import { _resetSessionTokenIdentityForTests } from './session-token-identity';
import { enqueueTokenMutation, resetTokenMutationQueue } from './token-mutation-queue';
import {
  _resetUnregisterSessionForTests,
  observedRegistrationVersions,
} from './unregister-session';

const mocks = vi.hoisted(() => ({
  register:
    vi.fn<
      (
        input: Record<string, unknown>
      ) => Promise<{ success: boolean; registration?: { id: string; updatedAt: string } }>
    >(),
  unregister: vi.fn<(input: Record<string, unknown>) => Promise<{ success: boolean }>>(),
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
  _resetAndroidSessionTokensForTests();
  _resetSessionTokenIdentityForTests();
  _resetUnregisterSessionForTests();
  resetTokenMutationQueue();
  setAndroidSessionScope(CTX);
  _setDevicePushTokenReaderForTests(async () => {
    await Promise.resolve();
    return mocks.deviceToken;
  });
});

/** A device-token reader whose first read waits for `open()`; later reads answer at once. */
function slowFirstTokenRead(): { open: () => void; started: Promise<undefined> } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const { promise: started, resolve: markStarted } = Promise.withResolvers<undefined>();
  let first = true;
  _setDevicePushTokenReaderForTests(async () => {
    if (first) {
      first = false;
      markStarted(undefined);
      await promise;
    }
    return mocks.deviceToken;
  });
  return {
    open: () => {
      resolve(undefined);
    },
    started,
  };
}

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
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(1);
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
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(1);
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
    expect(hasPendingActivityUnregister).toHaveBeenCalledTimes(1);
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
    await retryAndroidSessionTokens();
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(mocks.register).toHaveBeenCalledTimes(2);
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
  it('a re-follow whose upsert runs before the release delete keeps the row', async () => {
    // A fresh process knows no token, so the release must read the device
    // token first; the re-follow's upsert overtakes it in the FIFO.
    const read = slowFirstTokenRead();
    const release = releaseAndroidSessionToken('session-1');
    await read.started;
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
    await read.started;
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
    const read = slowFirstTokenRead();
    const release = releaseAndroidSessionToken('session-1');
    await read.started;
    await registerAndroidSessionToken(FOLLOW);
    read.open();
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

describe('releaseAndroidSessionTokens batching', () => {
  it('uses one lookup and one unregister mutation for several sessions, ignoring other rows', async () => {
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' });
    vi.clearAllMocks();
    mocks.unregister.mockResolvedValue({ success: true });
    mocks.lookup.mockImplementation(async ({ activityTokens }: { activityTokens: string[] }) => {
      await Promise.resolve();
      return {
        expo: null,
        activity: activityTokens.flatMap(token => [
          ...['session-1', 'session-2'].map(sessionId => ({
            id: `reg:${token}:${sessionId}`,
            updatedAt: '1',
            token,
            sessionId,
          })),
          { id: `reg:${token}:session-9`, updatedAt: '1', token, sessionId: 'session-9' },
          { id: `reg:${token}:`, updatedAt: '1', token, sessionId: null },
        ]),
      };
    });

    await releaseAndroidSessionTokens(['session-1', 'session-2']);

    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: ['ExponentPushToken[device]'],
    });
    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [
        { id: 'reg:ExponentPushToken[device]:session-1', updatedAt: '1' },
        { id: 'reg:ExponentPushToken[device]:session-2', updatedAt: '1' },
      ],
    });
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(false);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });

  it('clears observed registration versions for rows retired by the batch delete', async () => {
    mocks.register.mockImplementation(input =>
      Promise.resolve({
        success: true,
        registration: {
          id: `reg:${String(input.token)}:${String(input.sessionId)}`,
          updatedAt: '7',
        },
      })
    );
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' });
    expect(observedRegistrationVersions(['ExponentPushToken[device]'])).toHaveLength(2);
    mocks.unregister.mockResolvedValue({ success: true });
    mocks.lookup.mockImplementation(async ({ activityTokens }: { activityTokens: string[] }) => {
      await Promise.resolve();
      return {
        expo: null,
        activity: activityTokens.flatMap(token =>
          ['session-1', 'session-2'].map(sessionId => ({
            id: `reg:${token}:${sessionId}`,
            updatedAt: '7',
            token,
            sessionId,
          }))
        ),
      };
    });

    await releaseAndroidSessionTokens(['session-1', 'session-2']);

    expect(observedRegistrationVersions(['ExponentPushToken[device]'])).toEqual([]);
  });

  it('skips a session re-followed before the queued barrier runs and keeps its token', async () => {
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    await registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-2' });
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    mocks.unregister.mockResolvedValue({ success: true });
    mocks.lookup.mockImplementation(async ({ activityTokens }: { activityTokens: string[] }) => {
      await Promise.resolve();
      return {
        expo: null,
        activity: activityTokens.flatMap(token =>
          ['session-1', 'session-2'].map(sessionId => ({
            id: `reg:${token}:${sessionId}`,
            updatedAt: '1',
            token,
            sessionId,
          }))
        ),
      };
    });
    const blocker = Promise.withResolvers<undefined>();
    const blocked = enqueueTokenMutation(async () => {
      await blocker.promise;
    });

    const release = releaseAndroidSessionTokens(['session-1', 'session-2']);
    const refollow = registerAndroidSessionToken({ ...FOLLOW, sessionId: 'session-1' });
    blocker.resolve(undefined);
    await Promise.all([blocked, release, refollow]);

    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith({
      registrations: [{ id: 'reg:ExponentPushToken[device]:session-2', updatedAt: '1' }],
    });
    expect(mocks.register).toHaveBeenCalledWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(true);
  });
});

describe('registerAndroidSessionTokens cold-start deduplication', () => {
  it('skips upserts for sessions whose token row already exists on the server', async () => {
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    mocks.lookup.mockResolvedValueOnce({
      expo: null,
      activity: [
        {
          id: 'reg:existing:session-1',
          updatedAt: '7',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-1',
        },
      ],
    });

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);

    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      activityTokens: ['ExponentPushToken[device]'],
    });
    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-2',
    });
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(true);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });

  it('does not claim an existing row while a pending unregister blocks it', async () => {
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    mocks.lookup.mockResolvedValue({
      expo: null,
      activity: [
        {
          id: 'reg:existing:session-1',
          updatedAt: '7',
          token: 'ExponentPushToken[device]',
          sessionId: 'session-1',
        },
      ],
    });
    vi.mocked(hasPendingActivityUnregister).mockResolvedValue(true);

    await registerAndroidSessionTokens([FOLLOW]);

    expect(mocks.register).not.toHaveBeenCalled();
    expect(androidSessionActivityTokens.has('ExponentPushToken[device]')).toBe(false);
    expect(isAndroidSessionTokenPending('session-1')).toBe(true);

    vi.mocked(hasPendingActivityUnregister).mockResolvedValue(false);
    await retryAndroidSessionTokens();

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
  });

  it('falls through to upserts when the lookup fails', async () => {
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    mocks.lookup.mockRejectedValueOnce(new Error('offline'));

    await registerAndroidSessionTokens([
      { ...FOLLOW, sessionId: 'session-1' },
      { ...FOLLOW, sessionId: 'session-2' },
    ]);

    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(mocks.register).toHaveBeenCalledTimes(2);
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    expect(isAndroidSessionTokenPending('session-2')).toBe(false);
  });

  it('does not claim an existing row while its release is still deleting it', async () => {
    await registerAndroidSessionToken(FOLLOW);
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });
    mocks.unregister.mockResolvedValue({ success: true });
    const existingRow = {
      id: 'reg:exponent-session-1',
      updatedAt: '7',
      token: 'ExponentPushToken[device]',
      sessionId: 'session-1',
    };
    const releaseLookup = Promise.withResolvers<{ expo: null; activity: (typeof existingRow)[] }>();
    const releaseLookupStarted = Promise.withResolvers<undefined>();
    let lookupCalls = 0;
    mocks.lookup.mockImplementation(({ activityTokens }: { activityTokens: string[] }) => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        releaseLookupStarted.resolve(undefined);
        return releaseLookup.promise;
      }
      expect(activityTokens).toEqual(['ExponentPushToken[device]']);
      return Promise.resolve({ expo: null, activity: [existingRow] });
    });

    const release = releaseAndroidSessionToken('session-1');
    await releaseLookupStarted.promise;
    const register = registerAndroidSessionTokens([FOLLOW]);
    await vi.waitFor(() => {
      expect(lookupCalls).toBe(2);
    });
    releaseLookup.resolve({ expo: null, activity: [existingRow] });
    await Promise.all([release, register]);

    expect(mocks.register).toHaveBeenCalledExactlyOnceWith({
      token: 'ExponentPushToken[device]',
      kind: 'android_session_ongoing',
      platform: 'android',
      organizationId: null,
      sessionId: 'session-1',
    });
    expect(isAndroidSessionTokenPending('session-1')).toBe(false);
    await retryAndroidSessionTokens();
    expect(mocks.register).toHaveBeenCalledTimes(1);
  });

  it('does not look up existing rows for a single-session follow', async () => {
    vi.clearAllMocks();
    mocks.register.mockResolvedValue({ success: true });

    await registerAndroidSessionToken(FOLLOW);

    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.register).toHaveBeenCalledTimes(1);
  });
});
