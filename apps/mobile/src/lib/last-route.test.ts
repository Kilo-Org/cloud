/* oxlint-disable max-lines -- coalescing, durability, and restart-read cases share one injected SecureStore harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _hydrateLastRouteForTests,
  _resetLastRouteForTests,
  _setLastRouteForTests,
  _setSecureStoreForTests,
  clearLastRoute,
  consumeLastRouteForRepair,
  consumeRestoredRouteOpen,
  flushLastRouteMirror,
  getLastRoute,
  getLastRouteSnapshot,
  isLastRouteHydrated,
  type LastRouteRecord,
  noteRestoredRouteOpen,
  prepareLastRouteRepair,
  recordLastRoute,
  subscribeLastRoute,
  waitForLastRouteClear,
} from './last-route';

const KEY = 'last-route';

const store = new Map<string, string>();

// Fake SecureStore surface backed by an in-memory Map, injected through the
// test-only setter so the durable mirror never loads the real native module.
const secureStoreMock = {
  setItemAsync: vi.fn(async (key: string, value: string) => {
    store.set(key, value);
    await Promise.resolve();
  }),
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
    await Promise.resolve();
  }),
};

function recordFor(href: string, userId: string): string {
  return JSON.stringify({ href, userId, storedAt: 1_700_000_000_000 });
}

function mirroredRecord(): LastRouteRecord {
  return JSON.parse(store.get(KEY) ?? '{}') as LastRouteRecord;
}

/**
 * Let the serialized SecureStore mirror drain. The mock operations settle in
 * microtasks, and the mirror chain awaits its predecessor, so one macrotask
 * boundary runs the whole chain.
 */
async function flushMirror(): Promise<void> {
  flushLastRouteMirror();
  await new Promise<undefined>(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  store.clear();
  secureStoreMock.setItemAsync.mockClear();
  secureStoreMock.getItemAsync.mockClear();
  secureStoreMock.deleteItemAsync.mockClear();
  _resetLastRouteForTests();
  _setSecureStoreForTests(secureStoreMock);
});

afterEach(() => {
  _resetLastRouteForTests();
  vi.useRealTimers();
  _setSecureStoreForTests(null);
});

describe('recordLastRoute', () => {
  it('records the href for the signed-in account and mirrors it', async () => {
    // The layout's repair consumes (and latches) before any write is accepted.
    consumeLastRouteForRepair('u1');
    recordLastRoute('/(app)/(tabs)/(3_profile)/profiles/p1/variables', 'u1');
    await flushMirror();

    expect(getLastRoute('u1')).toBe('/(app)/(tabs)/(3_profile)/profiles/p1/variables');
    expect(store.get(KEY)).toBeTypeOf('string');
  });

  it('records nothing while signed out', () => {
    recordLastRoute('/(app)', null);
    expect(getLastRouteSnapshot()).toBeNull();
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
  });

  it('records nothing for an empty href', () => {
    consumeLastRouteForRepair('u1');
    recordLastRoute('', 'u1');
    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('a later record wins and lands after the earlier mirror write', async () => {
    consumeLastRouteForRepair('u1');
    recordLastRoute('/(app)/a', 'u1');
    recordLastRoute('/(app)/b', 'u1');
    await flushMirror();

    expect(getLastRoute('u1')).toBe('/(app)/b');
    const mirrored = JSON.parse(store.get(KEY) ?? '{}') as LastRouteRecord;
    expect(mirrored.href).toBe('/(app)/b');
    expect(mirrored.userId).toBe('u1');
  });
});

describe('hydration state', () => {
  it('is not hydrated before the restart read settles', () => {
    _resetLastRouteForTests();
    expect(isLastRouteHydrated()).toBe(false);
  });

  it('is hydrated after the restart read settles on an absent mirror', async () => {
    await _hydrateLastRouteForTests();
    expect(isLastRouteHydrated()).toBe(true);
  });

  it('is hydrated after the restart read settles on a stored record', async () => {
    store.set(KEY, recordFor('/(app)/a', 'u1'));
    await _hydrateLastRouteForTests();
    expect(isLastRouteHydrated()).toBe(true);
    expect(getLastRoute('u1')).toBe('/(app)/a');
  });

  it('is hydrated when the mirror read fails', async () => {
    secureStoreMock.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    await _hydrateLastRouteForTests();
    expect(isLastRouteHydrated()).toBe(true);
    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('notifies subscribers when hydration settles', async () => {
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeLastRoute(listener);
    await _hydrateLastRouteForTests();
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });
});

describe('consumeLastRouteForRepair', () => {
  it('keeps the focused profile route while root Retry remounts at Home', () => {
    const profileRoute = '/(app)/(tabs)/(3_profile)/profiles/new';
    consumeLastRouteForRepair('u1');
    recordLastRoute(profileRoute, 'u1');

    prepareLastRouteRepair();
    expect(recordLastRoute('/(app)/(tabs)/(0_home)', 'u1')).toBe(false);
    expect(consumeLastRouteForRepair('other-account')).toBeNull();
    expect(consumeLastRouteForRepair('u1')).toBe(profileRoute);

    expect(recordLastRoute('/(app)/(tabs)/(0_home)', 'u1')).toBe(true);
    expect(getLastRoute('u1')).toBe('/(app)/(tabs)/(0_home)');
  });

  it('keeps returning the record; the caller latches the repair once', async () => {
    store.set(KEY, recordFor('/(app)/variables', 'u1'));
    await _hydrateLastRouteForTests();

    expect(consumeLastRouteForRepair('u1')).toBe('/(app)/variables');
    // The repair-once latch lives in the caller; the store keeps the record.
    expect(consumeLastRouteForRepair('u1')).toBe('/(app)/variables');
  });

  it('returns null for a record owned by another account', async () => {
    store.set(KEY, recordFor('/(app)/variables', 'someone-else'));
    await _hydrateLastRouteForTests();

    expect(consumeLastRouteForRepair('u1')).toBeNull();
  });

  it('opens recording from then on', async () => {
    store.set(KEY, recordFor('/(app)/variables', 'u1'));
    await _hydrateLastRouteForTests();

    consumeLastRouteForRepair('u1');
    recordLastRoute('/(app)/(tabs)/(0_home)', 'u1');
    expect(getLastRoute('u1')).toBe('/(app)/(tabs)/(0_home)');
  });

  it('holds recording before the repair consumed the record', async () => {
    store.set(KEY, recordFor('/(app)/variables', 'u1'));
    await _hydrateLastRouteForTests();

    // The cold start's first commit (the base Intent's restored route) must
    // not overwrite the persisted record before the repair reads it.
    recordLastRoute('/agent-chat/ses_stale', 'u1');
    expect(getLastRoute('u1')).toBe('/(app)/variables');
    expect(consumeLastRouteForRepair('u1')).toBe('/(app)/variables');
  });
});

describe('consumeRestoredRouteOpen', () => {
  it('marks the route the repair opened, groups and query included', () => {
    noteRestoredRouteOpen('/(app)/agent-chat/ses_1?at=msg_2');

    expect(consumeRestoredRouteOpen('/agent-chat/ses_1')).toBe(true);
  });

  it('is one-shot, so a later open of the same route answers for itself', () => {
    noteRestoredRouteOpen('/(app)/agent-chat/ses_1');
    expect(consumeRestoredRouteOpen('/agent-chat/ses_1')).toBe(true);

    expect(consumeRestoredRouteOpen('/agent-chat/ses_1')).toBe(false);
  });

  it('does not mark a different route, and the next route is unmarked', () => {
    noteRestoredRouteOpen('/(app)/agent-chat/ses_1');

    expect(consumeRestoredRouteOpen('/(app)/(tabs)/(0_home)')).toBe(false);
    expect(consumeRestoredRouteOpen('/agent-chat/ses_1')).toBe(false);
  });

  it('marks nothing when no restore ran', () => {
    expect(consumeRestoredRouteOpen('/agent-chat/ses_1')).toBe(false);
  });
});

describe('getLastRoute', () => {
  it('returns null for a record owned by another account', () => {
    _setLastRouteForTests({
      href: '/(app)/a',
      userId: 'someone-else',
      storedAt: 1,
    });
    expect(getLastRoute('u1')).toBeNull();
  });

  it('returns null without a user id', () => {
    consumeLastRouteForRepair(null);
    recordLastRoute('/(app)/a', 'u1');
    expect(getLastRoute(null)).toBeNull();
  });
});

describe('subscribeLastRoute (the restart read)', () => {
  it('rehydrates the mirrored record on subscribe', async () => {
    store.set(KEY, recordFor('/(app)/variables', 'u1'));
    await _hydrateLastRouteForTests();

    expect(getLastRoute('u1')).toBe('/(app)/variables');
  });

  it('a corrupt mirror reads as absent', async () => {
    store.set(KEY, '{not json');
    await _hydrateLastRouteForTests();

    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('a mirrored route pattern reads as absent', async () => {
    store.set(KEY, recordFor('/(app)/(tabs)/(3_profile)/profiles/[profileId]/variables', 'u1'));
    await _hydrateLastRouteForTests();

    expect(getLastRouteSnapshot()).toBeNull();
    expect(getLastRoute('u1')).toBeNull();
    expect(consumeLastRouteForRepair('u1')).toBeNull();
  });

  it('a mirrored picker route reads as absent', async () => {
    // A build before pickers were excluded could persist the sheet that was on
    // top. Replaying it reopens the expired shell over the start route, with no
    // screen behind it to reopen the picker from.
    store.set(KEY, recordFor('/(app)/agent-chat/repo-picker', 'u1'));
    await _hydrateLastRouteForTests();

    expect(getLastRouteSnapshot()).toBeNull();
    expect(getLastRoute('u1')).toBeNull();
    expect(consumeLastRouteForRepair('u1')).toBeNull();
  });

  it.each([
    [
      '/(app)/(tabs)/(3_profile)/code-reviewer/personal/reviews',
      '/(app)/code-reviewer/personal/reviews',
    ],
    [
      '/(app)/(tabs)/(3_profile)/security-agent/org-1/findings/f_1',
      '/(app)/security-agent/org-1/findings/f_1',
    ],
    ['/(app)/(tabs)/(3_profile)/notifications', '/(app)/notifications'],
    ['/(app)/device-sessions', '/(app)/(tabs)/(3_profile)/device-sessions'],
  ])('rehydrates a %s record at the path the screen has now', async (stored, current) => {
    // Mirrored before these surfaces moved: replaying the old href after the
    // update opens an unmatched route, so the record is read at the screen's
    // current path.
    store.set(KEY, recordFor(stored, 'u1'));
    await _hydrateLastRouteForTests();

    expect(getLastRoute('u1')).toBe(current);
  });

  it('a record written during the restart read owns the state', async () => {
    const gate = Promise.withResolvers<undefined>();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return recordFor('/(app)/from-mirror', 'u1');
    });
    const hydrationPromise = _hydrateLastRouteForTests();

    // A write before the repair consumed the mirror record is dropped: on a
    // cold start that write would be the base Intent's restored route.
    recordLastRoute('/(app)/live', 'u1');
    gate.resolve(undefined);
    await hydrationPromise;

    expect(getLastRoute('u1')).toBe('/(app)/from-mirror');
  });

  it('a clear during the restart read keeps the record dropped', async () => {
    const gate = Promise.withResolvers<undefined>();
    secureStoreMock.getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return recordFor('/(app)/from-mirror', 'u1');
    });
    const hydrationPromise = _hydrateLastRouteForTests();

    clearLastRoute();
    gate.resolve(undefined);
    await hydrationPromise;

    expect(getLastRouteSnapshot()).toBeNull();
  });

  it('stops notifying an unsubscribed listener', () => {
    consumeLastRouteForRepair('u1');
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeLastRoute(listener);
    unsubscribe();

    expect(recordLastRoute('/(app)/a', 'u1')).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  it('a foreign-account record is not offered after rehydrate', async () => {
    store.set(KEY, recordFor('/(app)/a', 'former-user'));
    await _hydrateLastRouteForTests();

    expect(getLastRoute('u1')).toBeNull();
    // And the snapshot still names the stored value: callers decide by id.
    expect(getLastRouteSnapshot()?.userId).toBe('former-user');
  });
});

describe('clearLastRoute', () => {
  it('drops the in-memory record and the mirror', async () => {
    consumeLastRouteForRepair('u1');
    expect(recordLastRoute('/(app)/a', 'u1')).toBe(true);
    await flushMirror();

    expect(getLastRoute('u1')).toBe('/(app)/a');
    expect(mirroredRecord().href).toBe('/(app)/a');

    clearLastRoute();
    await flushMirror();

    expect(getLastRouteSnapshot()).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });
});

describe('mirror write coalescing', () => {
  it('coalesces a synchronous navigation burst into one trailing write', async () => {
    consumeLastRouteForRepair('u1');
    vi.useFakeTimers();

    recordLastRoute('/(app)/a', 'u1');
    recordLastRoute('/(app)/b', 'u1');
    recordLastRoute('/(app)/c', 'u1');
    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    // In-memory state updates synchronously even while the write is deferred.
    expect(getLastRoute('u1')).toBe('/(app)/c');

    await vi.advanceTimersByTimeAsync(1000);

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    expect(mirroredRecord().href).toBe('/(app)/c');
  });

  it('coalesces routes arriving while a mirror write is in flight', async () => {
    consumeLastRouteForRepair('u1');
    vi.useFakeTimers();
    const gate = Promise.withResolvers<undefined>();
    secureStoreMock.setItemAsync.mockImplementationOnce(async (key, value) => {
      await gate.promise;
      store.set(key, value);
    });

    recordLastRoute('/(app)/a', 'u1');
    flushLastRouteMirror();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);

    // Queue 'b' onto the mirror chain while 'a' is still in flight.
    recordLastRoute('/(app)/b', 'u1');
    flushLastRouteMirror();
    await Promise.resolve();
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);

    // 'c' supersedes the queued 'b' before the in-flight write settles, and
    // its trailing timer expires while 'a' is still in flight.
    recordLastRoute('/(app)/c', 'u1');
    await vi.advanceTimersByTimeAsync(1000);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    vi.useRealTimers();
    await flushMirror();

    const written = secureStoreMock.setItemAsync.mock.calls.map(call => {
      const value = JSON.parse(call[1]) as LastRouteRecord;
      return value.href;
    });
    expect(written).toEqual(['/(app)/a', '/(app)/c']);
    expect(mirroredRecord().href).toBe('/(app)/c');
  });

  it('clearLastRoute cancels a pending trailing write', async () => {
    consumeLastRouteForRepair('u1');
    vi.useFakeTimers();

    recordLastRoute('/(app)/a', 'u1');
    clearLastRoute();
    await vi.advanceTimersByTimeAsync(1000);
    await waitForLastRouteClear();

    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
    expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(store.has(KEY)).toBe(false);
  });

  it('a pre-clear queued write cannot land or consume a post-clear record', async () => {
    consumeLastRouteForRepair('u1');
    const gate = Promise.withResolvers<undefined>();
    secureStoreMock.setItemAsync.mockImplementationOnce(async (key, value) => {
      await gate.promise;
      store.set(key, value);
    });

    recordLastRoute('/(app)/in-flight', 'u1');
    flushLastRouteMirror();
    recordLastRoute('/(app)/pre-clear', 'u1');
    flushLastRouteMirror();
    clearLastRoute();
    recordLastRoute('/(app)/post-clear', 'u1');
    flushLastRouteMirror();

    gate.resolve(undefined);
    await flushMirror();

    const written = secureStoreMock.setItemAsync.mock.calls.map(call => {
      const value = JSON.parse(call[1]) as LastRouteRecord;
      return value.href;
    });
    expect(written).toEqual(['/(app)/in-flight', '/(app)/post-clear']);
    expect(mirroredRecord().href).toBe('/(app)/post-clear');
  });

  it('flushes the pending route immediately on demand', async () => {
    consumeLastRouteForRepair('u1');
    vi.useFakeTimers();

    recordLastRoute('/(app)/a', 'u1');
    flushLastRouteMirror();
    await vi.advanceTimersByTimeAsync(0);

    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
    expect(mirroredRecord().href).toBe('/(app)/a');

    // The cancelled trailing window must not produce a duplicate write.
    await vi.advanceTimersByTimeAsync(1000);
    expect(secureStoreMock.setItemAsync).toHaveBeenCalledTimes(1);
  });

  it('resetting for tests cancels a pending trailing write', async () => {
    consumeLastRouteForRepair('u1');
    vi.useFakeTimers();

    recordLastRoute('/(app)/a', 'u1');
    _resetLastRouteForTests();
    await vi.advanceTimersByTimeAsync(1000);

    expect(secureStoreMock.setItemAsync).not.toHaveBeenCalled();
  });
});

describe('record shape', () => {
  it('records the href, the account and a timestamp through the write path', () => {
    consumeLastRouteForRepair('u1');
    recordLastRoute('/(app)/(tabs)/(0_home)', 'u1');

    const snapshot = getLastRouteSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.href).toBe('/(app)/(tabs)/(0_home)');
    expect(snapshot?.userId).toBe('u1');
    expect(snapshot?.storedAt).toBeTypeOf('number');
    expect(getLastRoute('u1')).toBe('/(app)/(tabs)/(0_home)');
  });

  it('hydrates the href, the account and a timestamp off the mirror', async () => {
    store.set(KEY, recordFor('/(app)/(tabs)/(0_home)', 'u1'));
    await _hydrateLastRouteForTests();

    const snapshot = getLastRouteSnapshot();
    expect(snapshot?.href).toBe('/(app)/(tabs)/(0_home)');
    expect(snapshot?.userId).toBe('u1');
    expect(snapshot?.storedAt).toBeTypeOf('number');
  });
});
