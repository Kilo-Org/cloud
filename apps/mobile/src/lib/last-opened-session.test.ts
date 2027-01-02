import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deriveLauncherTargets } from './launcher-surfaces';
import {
  deferred,
  flushMirror,
  flushRetryBudget,
  installHealthyStore,
  KEY,
  recordFor,
  refusedRead,
  store,
} from './last-opened-session.test-helpers';
import { setProtectedDataAvailable } from './protected-data';
import {
  _hydrateLastOpenedSessionForTests,
  _resetLastOpenedSessionForTests,
  clearLastOpenedSession,
  getLastOpenedSession,
  getLastOpenedSessionSnapshot,
  recordLastOpenedSession,
  subscribeLastOpenedSession,
} from './last-opened-session';

// The fake SecureStore surface must be hoisted in this file, so it stays here
// rather than in the helpers module.
const getItemAsync = vi.hoisted(() => vi.fn<(key: string) => Promise<string | null>>());
const setItemAsync = vi.hoisted(() => vi.fn<(key: string, value: string) => Promise<void>>());
const deleteItemAsync = vi.hoisted(() => vi.fn<(key: string) => Promise<void>>());

vi.mock('expo-secure-store', () => ({ getItemAsync, setItemAsync, deleteItemAsync }));
// The retry helper reads the bundle-time fault window; the app build's `extra`
// cannot load under Vitest, and this suite drives its own refusals.
vi.mock('@/lib/config', () => ({ E2E_SECURE_STORE_FAULT_MS: 0 }));

beforeEach(() => {
  vi.useFakeTimers();
  _resetLastOpenedSessionForTests();
  installHealthyStore({ getItemAsync, setItemAsync, deleteItemAsync });
});

afterEach(() => {
  _resetLastOpenedSessionForTests();
  store.clear();
  vi.useRealTimers();
});

describe('last opened session hydration', () => {
  it('does not let a retryable read undo a clear', async () => {
    // The mirror still holds a record, and the delete is skipped while the
    // device is locked, so only the settled state keeps it from coming back.
    store.set(KEY, recordFor('s1', 'u1'));
    getItemAsync.mockImplementation(() => refusedRead('keychain unavailable'));

    // Spend the first read so the hydration is retryable.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushRetryBudget();
    expect(getItemAsync).toHaveBeenCalledTimes(4);

    clearLastOpenedSession();
    await flushMirror();

    // A later reader must not ask the mirror again: the clear is the answer.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getLastOpenedSessionSnapshot()).toBeNull();
    expect(getItemAsync).toHaveBeenCalledTimes(4);
  });

  it('does not let a read in flight at clear time reopen the hydration', async () => {
    store.set(KEY, recordFor('s1', 'u1'));
    // Every read of this budget refuses, and the first one is held open until
    // after the clear has landed.
    const gate = deferred();
    getItemAsync.mockImplementation(async () => {
      await gate.promise;
      throw new Error('keychain unavailable');
    });

    expect(getLastOpenedSession('u1')).toBeNull();
    clearLastOpenedSession();
    gate.resolve();
    await flushRetryBudget();

    // The clear owns the state, so the refusal it did not cause must not reopen
    // the hydration: no later reader asks the mirror and the removed record
    // cannot come back.
    expect(getLastOpenedSessionSnapshot()).toBeNull();
    const settledReads = getItemAsync.mock.calls.length;

    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync.mock.calls.length).toBe(settledReads);
    expect(getLastOpenedSessionSnapshot()).toBeNull();
  });

  it('settles the state when a write lands during the restart read', async () => {
    store.set(KEY, recordFor('stale', 'u1'));
    // Hold the read open so a live write can own the state first.
    const gate = deferred();
    getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return recordFor('stale', 'u1');
    });

    expect(getLastOpenedSession('u1')).toBeNull();
    recordLastOpenedSession('fresh', 'u1');
    gate.resolve();
    await flushRetryBudget();

    // The write owns the state, so the superseded read leaves it settled: a
    // later reader does not go back to the mirror.
    expect(getLastOpenedSession('u1')).toBe('fresh');
    const settledReads = getItemAsync.mock.calls.length;
    expect(getLastOpenedSession('u1')).toBe('fresh');
    await flushMirror();
    expect(getItemAsync.mock.calls.length).toBe(settledReads);
  });

  it('keeps a record written while the restart read is pending over the stale mirror', async () => {
    store.set(KEY, recordFor('stale', 'u1'));

    // Hold the restart read open so a live write can land mid-read.
    const gate = deferred();
    getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return recordFor('stale', 'u1');
    });

    const hydrationPromise = _hydrateLastOpenedSessionForTests();
    recordLastOpenedSession('fresh', 'u1');

    gate.resolve();
    await hydrationPromise;

    expect(getLastOpenedSession('u1')).toBe('fresh');
    expect(getLastOpenedSessionSnapshot()).toBe('fresh');
  });

  it('does not restore a record after a clear that lands mid-read', async () => {
    const staleRaw = recordFor('stale', 'u1');
    store.set(KEY, staleRaw);

    const gate = deferred();
    getItemAsync.mockImplementationOnce(async () => {
      await gate.promise;
      return staleRaw;
    });

    const hydrationPromise = _hydrateLastOpenedSessionForTests();
    clearLastOpenedSession();

    gate.resolve();
    await hydrationPromise;

    expect(getLastOpenedSessionSnapshot()).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });

  it('offers the session once a refused first read is retried successfully', async () => {
    store.set(KEY, recordFor('s7', 'u1'));
    getItemAsync.mockImplementationOnce(() => refusedRead('keychain unavailable'));
    const listener = vi.fn<() => void>();
    const unsubscribe = subscribeLastOpenedSession(listener);

    // The first read of the budget is refused; the retry after the backoff
    // answers with the mirrored record.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushRetryBudget();

    expect(getItemAsync).toHaveBeenCalledTimes(2);
    expect(getLastOpenedSession('u1')).toBe('s7');
    expect(getLastOpenedSessionSnapshot()).toBe('s7');
    expect(listener).toHaveBeenCalled();
    // The launcher surface the read feeds now offers the session.
    expect(
      deriveLauncherTargets({ waiting: [], lastOpenedSessionId: getLastOpenedSession('u1') })
        .openLastSessionUrl
    ).toBe('kiloapp:///cloud/sessions/s7');
    unsubscribe();
  });

  it('does not cache a spent read budget, so the next reader answers the record', async () => {
    store.set(KEY, recordFor('s7', 'u1'));
    getItemAsync.mockImplementation(() => refusedRead('keychain unavailable'));

    expect(getLastOpenedSession('u1')).toBeNull();
    await flushRetryBudget();

    // Four attempts is the whole budget, and the absence they left is not the
    // mirror's answer: this run keeps no cached hydration for it.
    expect(getItemAsync).toHaveBeenCalledTimes(4);
    expect(getLastOpenedSessionSnapshot()).toBeNull();

    // A reader inside the cooldown returns without touching the keychain.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(4);

    // The keychain answers again after the cooldown. The next reader reads once
    // and restores the record: the spent budget did not become this run's answer.
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return store.get(key) ?? null;
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();

    expect(getLastOpenedSession('u1')).toBe('s7');
    expect(getLastOpenedSessionSnapshot()).toBe('s7');
    expect(getItemAsync).toHaveBeenCalledTimes(5);
  });

  it('keeps a read that answered no record for the run', async () => {
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(1);

    // Nothing stored is the answer: this run does not ask the keychain again.
    expect(getLastOpenedSession('u1')).toBeNull();
    expect(getLastOpenedSessionSnapshot()).toBeNull();
    getLastOpenedSession('u2');
    await flushMirror();

    expect(getItemAsync).toHaveBeenCalledTimes(1);
  });

  it('reports one failure however many readers a broken keychain meets', async () => {
    const { setTelemetrySink } = await import('@/lib/telemetry/error-sink');
    const events: { fingerprint?: readonly string[] }[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    try {
      store.set(KEY, recordFor('s7', 'u1'));
      getItemAsync.mockImplementation(() => refusedRead('keychain unavailable'));

      // The first reader spends the reported budget.
      expect(getLastOpenedSession('u1')).toBeNull();
      await flushRetryBudget();
      expect(getItemAsync).toHaveBeenCalledTimes(4);

      // Every later reader inside the cooldown — the launcher mount re-reads on
      // each render — returns without touching the keychain, so one broken
      // keychain is one event and one native budget per window.
      expect(getLastOpenedSession('u1')).toBeNull();
      await flushMirror();
      expect(getLastOpenedSession('u1')).toBeNull();
      await flushMirror();
      expect(getLastOpenedSession('u1')).toBeNull();
      await flushMirror();
      expect(getItemAsync).toHaveBeenCalledTimes(4);

      expect(events).toHaveLength(1);
      expect(events[0]?.fingerprint).toEqual(['secure-store-failure', 'read']);
    } finally {
      setTelemetrySink(null);
    }
  });

  it('gates repeated readers inside the backoff window and retries once per window', async () => {
    store.set(KEY, recordFor('s7', 'u1'));
    getItemAsync.mockImplementation(() => refusedRead('keychain unavailable'));

    // The first read spends the reported budget and starts the 5s cooldown.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushRetryBudget();
    expect(getItemAsync).toHaveBeenCalledTimes(4);

    // Readers and subscriptions inside the window add no native reads.
    for (let i = 0; i < 5; i += 1) {
      expect(getLastOpenedSession('u1')).toBeNull();
    }
    const unsubscribe = subscribeLastOpenedSession(vi.fn<() => void>());
    unsubscribe();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(4);

    // The cooldown expires: the next reader makes exactly one silent attempt
    // and its failure re-arms a longer window.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(5);

    // Expiry permits one more attempt, which recovers the mirrored record.
    getItemAsync.mockImplementation(async (key: string) => {
      await Promise.resolve();
      return store.get(key) ?? null;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getLastOpenedSession('u1')).toBe('s7');
    expect(getLastOpenedSessionSnapshot()).toBe('s7');
    expect(getItemAsync).toHaveBeenCalledTimes(6);
  });

  it('caps the failure backoff at one minute', async () => {
    getItemAsync.mockImplementation(() => refusedRead('keychain unavailable'));

    // Each failed window doubles: 5s, 10s, 20s, 40s, then the 60s cap.
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushRetryBudget();
    expect(getItemAsync).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    await vi.advanceTimersByTimeAsync(20_100);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    await vi.advanceTimersByTimeAsync(40_100);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(8);

    // The fifth window is capped at 60s rather than doubling to 80s: it is
    // still gated after 59s and expires by 61s.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(8);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(getLastOpenedSession('u1')).toBeNull();
    await flushMirror();
    expect(getItemAsync).toHaveBeenCalledTimes(9);
  });

  it('reads again at the unlock when the device refused the read while locked', async () => {
    store.set(KEY, recordFor('s7', 'u1'));

    setProtectedDataAvailable(false);
    try {
      // The mount subscribes on a device whose keychain is still closed. A
      // locked device refuses the guard before the store, so the read costs no
      // keychain call and files no failure.
      const listener = vi.fn<() => void>();
      const unsubscribe = subscribeLastOpenedSession(listener);
      await flushRetryBudget();
      expect(getItemAsync).not.toHaveBeenCalled();
      expect(getLastOpenedSessionSnapshot()).toBeNull();

      // The unlock is the answer becoming readable: the armed re-read restores
      // the record and re-renders the subscriber.
      setProtectedDataAvailable(true);
      await flushMirror();

      expect(getItemAsync).toHaveBeenCalledOnce();
      expect(getLastOpenedSession('u1')).toBe('s7');
      expect(getLastOpenedSessionSnapshot()).toBe('s7');
      expect(listener).toHaveBeenCalled();
      unsubscribe();
    } finally {
      setProtectedDataAvailable(true);
    }
  });
});
