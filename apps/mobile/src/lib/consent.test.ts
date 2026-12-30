/* oxlint-disable max-lines */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

const posthogMock = vi.hoisted(() => {
  const captureEvent = vi.fn();
  const flushLastPostHogEvent = vi.fn().mockResolvedValue(undefined);
  let isReady = false;
  let readyListener: (() => void) | null = null;
  const isPostHogReady = vi.fn(() => isReady);
  const subscribeToPostHogReady = vi.fn((listener: () => void) => {
    readyListener = listener;
    return () => {
      if (readyListener === listener) {
        readyListener = null;
      }
    };
  });
  return {
    captureEvent,
    flushLastPostHogEvent,
    isPostHogReady,
    subscribeToPostHogReady,
    setReady(value: boolean) {
      isReady = value;
    },
    fireReady() {
      readyListener?.();
    },
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  }),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  }),
}));

vi.mock('@/lib/analytics/posthog', () => ({
  captureEvent: posthogMock.captureEvent,
  flushLastPostHogEvent: posthogMock.flushLastPostHogEvent,
  isPostHogReady: posthogMock.isPostHogReady,
  subscribeToPostHogReady: posthogMock.subscribeToPostHogReady,
  CONSENT_OUTCOME_EVENT: 'consent_outcome',
}));

/* eslint-disable import/first */
import * as SecureStore from 'expo-secure-store';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { chainSave } from '@/lib/hooks/save-chain';
import { ProtectedDataUnavailableError, setProtectedDataAvailable } from '@/lib/protected-data';
/* eslint-enable import/first */

async function flushMicrotasks(): Promise<void> {
  await new Promise(resolve => {
    setImmediate(resolve);
  });
}

function keyForTest(userId: string): string {
  return `consent-accepted-${[...new TextEncoder().encode(userId)]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')}`;
}

function currentRecord(optional: boolean): string {
  return JSON.stringify({ v: 3, optional });
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function readCount(): number {
  return vi.mocked(SecureStore.getItemAsync).mock.calls.length;
}

function installDefaultStoreMocks(): void {
  const getItem = vi.mocked(SecureStore.getItemAsync);
  getItem.mockReset();
  getItem.mockImplementation(async (key: string) => {
    await Promise.resolve();
    return store.get(key) ?? null;
  });
  const setItem = vi.mocked(SecureStore.setItemAsync);
  setItem.mockReset();
  setItem.mockImplementation(async (key: string, value: string) => {
    await Promise.resolve();
    store.set(key, value);
  });
  const deleteItem = vi.mocked(SecureStore.deleteItemAsync);
  deleteItem.mockReset();
  deleteItem.mockImplementation(async (key: string) => {
    await Promise.resolve();
    store.delete(key);
  });
}

beforeEach(async () => {
  store.clear();
  installDefaultStoreMocks();
  setProtectedDataAvailable(true);
  const { _resetConsentReadCacheForTests } = await import('./consent');
  _resetConsentReadCacheForTests();
});

describe('consent storage', () => {
  beforeEach(() => {
    store.clear();
  });

  it('returns false when nothing is stored for the user', async () => {
    const { hasAcceptedConsent, readConsent } = await import('./consent');

    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
  });

  it('returns true after acceptConsent for the same user', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent, hasAcceptedConsent } =
      await import('./consent');

    await acceptConsent('user-1');
    // Hex of "user-1"
    const storedRaw = store.get('consent-accepted-757365722d31');
    expect(storedRaw).toBe(JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false }));
    expect(await hasAcceptedConsent('user-1')).toBe(true);
  });

  it('uses a hex-encoded key that is injective for every user id', async () => {
    const { acceptConsent, hasAcceptedConsent } = await import('./consent');

    // These two ids differ only in stripped characters under the old scheme
    await acceptConsent('oauth/google:100000000000000000002');
    await acceptConsent('oauthgoogle100000000000000000002');

    const keys = [...store.keys()];
    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);

    expect(await hasAcceptedConsent('oauth/google:100000000000000000002')).toBe(true);
    expect(await hasAcceptedConsent('oauthgoogle100000000000000000002')).toBe(true);
  });

  it('returns false when the stored consent version is old', async () => {
    const { hasAcceptedConsent, readConsent } = await import('./consent');

    // Hex-encoded "user-1" is "757365722d31"
    store.set('consent-accepted-757365722d31', JSON.stringify({ v: 1, optional: false }));

    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      // The record is from an older version, so its choice seeds the new screen.
      previousOptional: false,
    });
  });

  it('returns false for old unversioned consent records', async () => {
    const { hasAcceptedConsent } = await import('./consent');

    // Hex of "user-1"
    store.set('consent-accepted-757365722d31', 'true');

    expect(await hasAcceptedConsent('user-1')).toBe(false);
  });

  it('deletes a legacy key and forces re-consent', async () => {
    const { hasAcceptedConsent, readConsent } = await import('./consent');

    // Old strip-based key for "oauth/google:foo"
    store.set('consent-accepted-oauthgooglefoo', JSON.stringify({ v: 1, optional: false }));

    expect(await hasAcceptedConsent('oauth/google:foo')).toBe(false);
    expect(await readConsent('oauth/google:foo')).toEqual({
      mandatory: false,
      optional: false,
      // A legacy key carries no record the new screen may read a choice from.
      previousOptional: undefined,
    });
    expect(store.has('consent-accepted-oauthgooglefoo')).toBe(false);
  });

  it('isolates acceptance per user id', async () => {
    const { acceptConsent, hasAcceptedConsent } = await import('./consent');

    await acceptConsent('user-1');
    expect(await hasAcceptedConsent('user-2')).toBe(false);
  });

  it('revokes acceptance and deletes both hex and legacy keys', async () => {
    const { CURRENT_CONSENT_VERSION, hasAcceptedConsent, revokeConsent } =
      await import('./consent');

    // Set up hex and legacy keys for the revoked user
    store.set(
      'consent-accepted-757365722d31',
      JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false })
    );
    store.set(
      'consent-accepted-user1',
      JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false })
    );

    // Set up keys for a different user to prove they survive
    store.set('consent-accepted-757365722d32', 'stale');
    store.set('consent-accepted-user2', 'stale');

    await revokeConsent('user-1');

    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(store.has('consent-accepted-757365722d31')).toBe(false);
    expect(store.has('consent-accepted-user1')).toBe(false);
    expect(store.has('consent-accepted-757365722d32')).toBe(true);
    expect(store.has('consent-accepted-user2')).toBe(true);
  });

  it('round-trips optional consent in a current-version record', async () => {
    const { acceptConsent, readConsent, hasAcceptedConsent } = await import('./consent');

    await acceptConsent('user-1', true);

    expect(await hasAcceptedConsent('user-1')).toBe(true);
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
  });

  it('acceptConsent with no second argument stores optional: false', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent, readConsent } = await import('./consent');

    await acceptConsent('user-1');

    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });

    // Hex of "user-1"
    const raw = store.get('consent-accepted-757365722d31');
    expect(raw).toBe(JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false }));
  });

  it('setOptionalConsent updates optional and leaves mandatory untouched', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent, readConsent, setOptionalConsent } =
      await import('./consent');

    await acceptConsent('user-1', true);

    await setOptionalConsent('user-1', false);

    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });

    const raw = store.get('consent-accepted-757365722d31');
    expect(raw).toBe(JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false }));
  });

  it('setOptionalConsent does nothing when no accepted record exists', async () => {
    const { acceptConsent, hasAcceptedConsent, readConsent, setOptionalConsent } =
      await import('./consent');

    await acceptConsent('user-2');
    await setOptionalConsent('user-1', true);

    // user-1 has no record — nothing changed
    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    // user-2 untouched
    expect(await hasAcceptedConsent('user-2')).toBe(true);
  });

  it('notifies listeners when consent changes for a user', async () => {
    const { acceptConsent, revokeConsent, subscribeToConsentChanges } = await import('./consent');
    const changes: string[] = [];

    const unsubscribe = subscribeToConsentChanges(change => {
      changes.push(
        `${change.userId}:${change.hasAccepted ? 'accepted' : 'revoked'}:optional=${change.optional}`
      );
    });

    await acceptConsent('user-1');
    await revokeConsent('user-1');
    unsubscribe();

    expect(changes).toEqual(['user-1:accepted:optional=false', 'user-1:revoked:optional=false']);
  });

  it('notifies with optional: true when accepted with optional consent', async () => {
    const { acceptConsent, subscribeToConsentChanges } = await import('./consent');
    const changes: string[] = [];

    const unsubscribe = subscribeToConsentChanges(change => {
      changes.push(`${change.userId}:optional=${change.optional}`);
    });

    await acceptConsent('user-1', true);
    unsubscribe();

    expect(changes).toEqual(['user-1:optional=true']);
  });

  it('setOptionalConsent notifies listeners', async () => {
    const { acceptConsent, setOptionalConsent, subscribeToConsentChanges } =
      await import('./consent');
    const changes: string[] = [];

    await acceptConsent('user-1');

    const unsubscribe = subscribeToConsentChanges(change => {
      changes.push(`${change.userId}:optional=${change.optional}`);
    });

    await setOptionalConsent('user-1', true);
    unsubscribe();

    expect(changes).toEqual(['user-1:optional=true']);
  });

  it('stops notifying unsubscribed consent listeners', async () => {
    const { acceptConsent, subscribeToConsentChanges } = await import('./consent');
    const changes: string[] = [];

    const unsubscribe = subscribeToConsentChanges(change => {
      changes.push(change.userId);
    });

    unsubscribe();
    await acceptConsent('user-1');

    expect(changes).toEqual([]);
  });

  it('a consent write queued across an auth epoch bump still lands', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent } = await import('./consent');
    let releaseBlock: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      releaseBlock = resolve;
    });

    // Hold the user's consent chain open, then queue acceptConsent behind it.
    // Consent is `account-metadata (persistent)`: it must SURVIVE sign-out,
    // so the queued write runs even though the epoch moved while it waited.
    const blocker = chainSave('consent-accepted-757365722d31', async () => {
      await gate;
    });
    const queued = acceptConsent('user-1');

    bumpAuthEpoch();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    releaseBlock!();
    await Promise.all([blocker, queued]);

    expect(store.get('consent-accepted-757365722d31')).toBe(
      JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: false })
    );
  });

  it('serializes concurrent consent writes for the same user in FIFO order', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent } = await import('./consent');
    let releaseFirst: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let firstWriteStarted = false;

    // Block the first write so the second can be observed waiting in the
    // queue instead of interleaving with it.
    vi.mocked(SecureStore.setItemAsync).mockImplementationOnce(async () => {
      firstWriteStarted = true;
      await gate;
    });

    const first = acceptConsent('user-1', false);
    const second = acceptConsent('user-1', true);

    await flushMicrotasks();
    // The first write holds the key's chain; the second has not started.
    expect(firstWriteStarted).toBe(true);
    expect(store.has('consent-accepted-757365722d31')).toBe(false);

    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    releaseFirst!();
    await Promise.all([first, second]);

    // Both writes landed without interleaving; the queued one is last.
    expect(store.get('consent-accepted-757365722d31')).toBe(
      JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: true })
    );
  });

  it('does not restore a consent record after a concurrent revoke', async () => {
    const { acceptConsent, hasAcceptedConsent, revokeConsent, setOptionalConsent } =
      await import('./consent');
    let releaseBlocker: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      releaseBlocker = resolve;
    });

    await acceptConsent('user-1', false);

    // Hold the user's consent chain open, then queue a revoke followed by a
    // stale optional-consent update. The update reads inside the same per-user
    // chain, so it observes the revoke's delete and must skip its write.
    const blocker = chainSave('consent-accepted-757365722d31', async () => {
      await gate;
    });
    const revoke = revokeConsent('user-1');
    const optionalUpdate = setOptionalConsent('user-1', true);

    await flushMicrotasks();
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    releaseBlocker!();
    await Promise.all([blocker, revoke, optionalUpdate]);

    // Revoke is authoritative: the queued optional update must not recreate it.
    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(store.has('consent-accepted-757365722d31')).toBe(false);
  });
});

describe('consent read caching', () => {
  it('reuses sequential reads for a non-sliding TTL and expires on clock jumps', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(true));
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      expect(await readConsent('user-1')).toEqual({
        mandatory: true,
        optional: true,
        previousOptional: undefined,
      });
      expect(await readConsent('user-1')).toEqual({
        mandatory: true,
        optional: true,
        previousOptional: undefined,
      });
      expect(readCount()).toBe(1);

      // Reading inside the window does not extend it.
      now.mockReturnValue(10_500);
      await readConsent('user-1');
      expect(readCount()).toBe(1);

      now.mockReturnValue(11_000);
      await readConsent('user-1');
      expect(readCount()).toBe(2);

      // A backward clock jump expires the entry even though it looks fresh.
      now.mockReturnValue(10_000);
      await readConsent('user-1');
      expect(readCount()).toBe(3);
    } finally {
      now.mockRestore();
    }
  });

  it('isolates cached reads per user id', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    store.set(keyForTest('user-2'), currentRecord(true));

    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(1);

    expect(await readConsent('user-2')).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
    expect(await readConsent('user-2')).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);
  });

  it('deduplicates concurrent reads for the same user', async () => {
    const { readConsent } = await import('./consent');
    const gate = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => gate.promise);

    const first = readConsent('user-1');
    const second = readConsent('user-1');
    await flushMicrotasks();
    expect(readCount()).toBe(1);

    gate.resolve(currentRecord(false));
    expect(await Promise.all([first, second])).toEqual([
      { mandatory: true, optional: false, previousOptional: undefined },
      { mandatory: true, optional: false, previousOptional: undefined },
    ]);
    expect(readCount()).toBe(1);
  });

  it('bounds the cache and bypasses caching for new users at capacity', async () => {
    const { readConsent } = await import('./consent');
    for (let index = 0; index < 40; index += 1) {
      store.set(keyForTest(`user-${index}`), currentRecord(false));
      // eslint-disable-next-line no-await-in-loop -- fill the cache in a deterministic order
      await readConsent(`user-${index}`);
    }
    expect(readCount()).toBe(40);

    await readConsent('user-0');
    expect(readCount()).toBe(40);

    await readConsent('user-39');
    expect(readCount()).toBe(41);
    await readConsent('user-39');
    expect(readCount()).toBe(42);

    await readConsent('user-0');
    expect(readCount()).toBe(42);
  });

  it('prunes expired entries before enforcing the cache capacity', async () => {
    const { readConsent } = await import('./consent');
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      for (let index = 0; index < 32; index += 1) {
        store.set(keyForTest(`user-${index}`), currentRecord(false));
        // eslint-disable-next-line no-await-in-loop -- fill the cache in a deterministic order
        await readConsent(`user-${index}`);
      }
      expect(readCount()).toBe(32);

      now.mockReturnValue(11_000);
      store.set(keyForTest('user-32'), currentRecord(false));
      await readConsent('user-32');
      expect(readCount()).toBe(33);

      await readConsent('user-32');
      expect(readCount()).toBe(33);

      await readConsent('user-0');
      expect(readCount()).toBe(34);
    } finally {
      now.mockRestore();
    }
  });

  it('lets retries start a fresh read after an in-flight read stalls past its dedup window', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    const stalled = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => stalled.promise);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    try {
      const first = readConsent('user-1');
      await flushMicrotasks();
      expect(readCount()).toBe(1);

      const joined = readConsent('user-1');
      await flushMicrotasks();
      expect(readCount()).toBe(1);

      now.mockReturnValue(20_000);
      expect(await readConsent('user-1')).toEqual({
        mandatory: true,
        optional: false,
        previousOptional: undefined,
      });
      expect(readCount()).toBe(2);

      stalled.resolve(currentRecord(false));
      expect(await Promise.all([first, joined])).toEqual([
        { mandatory: true, optional: false, previousOptional: undefined },
        { mandatory: true, optional: false, previousOptional: undefined },
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('bypasses deduplication at the in-flight capacity without dropping parked reads', async () => {
    const { readConsent } = await import('./consent');
    const pendingByKey = new Map<string, ReturnType<typeof deferred<string | null>>>();
    let overflowReads = 0;
    store.set(keyForTest('overflow'), currentRecord(false));
    vi.mocked(SecureStore.getItemAsync).mockImplementation(key => {
      if (key === keyForTest('overflow')) {
        overflowReads += 1;
        return Promise.resolve(store.get(key) ?? null);
      }
      const gate = deferred<string | null>();
      pendingByKey.set(key, gate);
      return gate.promise;
    });

    const parked = Array.from({ length: 32 }, (_, index) => readConsent(`parked-${index}`));
    await flushMicrotasks();
    expect(pendingByKey.size).toBe(32);

    const overflowFirst = readConsent('overflow');
    const overflowSecond = readConsent('overflow');
    await flushMicrotasks();
    expect(overflowReads).toBe(2);

    for (const gate of pendingByKey.values()) {
      gate.resolve(currentRecord(false));
    }
    const results = await Promise.all([...parked, overflowFirst, overflowSecond]);
    expect(results.every(state => state.mandatory)).toBe(true);
  });

  it('caches missing, old, and corrupt results with their existing semantics', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('old-user'), JSON.stringify({ v: 2, optional: true }));
    store.set(keyForTest('corrupt-user'), '{not-json');

    expect(await readConsent('missing-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(await readConsent('missing-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);

    expect(await readConsent('old-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: true,
    });
    expect(await readConsent('old-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: true,
    });
    expect(readCount()).toBe(4);

    expect(await readConsent('corrupt-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(await readConsent('corrupt-user')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(6);
  });

  it('never caches a rejected read and retries storage on the next call', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    let fail = true;
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key: string) => {
      await Promise.resolve();
      if (fail) {
        throw new Error('keychain unavailable');
      }
      return store.get(key) ?? null;
    });

    await expect(readConsent('user-1')).rejects.toThrow('keychain unavailable');
    fail = false;
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);

    await readConsent('user-1');
    expect(readCount()).toBe(2);
  });

  it('does not cache a result whose legacy cleanup failed, and retries cleanup', async () => {
    const { readConsent } = await import('./consent');
    store.set('consent-accepted-user1', JSON.stringify({ v: 1, optional: false }));
    vi.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('delete failed'));

    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(store.has('consent-accepted-user1')).toBe(true);
    expect(readCount()).toBe(2);

    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
    expect(store.has('consent-accepted-user1')).toBe(false);
    expect(readCount()).toBe(4);

    await readConsent('user-1');
    expect(readCount()).toBe(4);
  });

  it('invalidates cached reads on accept, optional update, and revoke', async () => {
    const { acceptConsent, readConsent, revokeConsent, setOptionalConsent } =
      await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));

    await readConsent('user-1');
    await readConsent('user-1');
    expect(readCount()).toBe(1);

    await acceptConsent('user-1', true);
    const afterAccept = readCount();
    const afterAcceptState = await readConsent('user-1');
    expect(afterAcceptState.optional).toBe(true);
    expect(readCount()).toBe(afterAccept + 1);

    await setOptionalConsent('user-1', false);
    const afterOptional = readCount();
    const afterOptionalState = await readConsent('user-1');
    expect(afterOptionalState.optional).toBe(false);
    expect(readCount()).toBe(afterOptional + 1);

    await revokeConsent('user-1');
    const afterRevoke = readCount();
    const afterRevokeState = await readConsent('user-1');
    expect(afterRevokeState.mandatory).toBe(false);
    expect(readCount()).toBeGreaterThan(afterRevoke);
  });

  it('invalidates cached reads when a mutation fails', async () => {
    const { acceptConsent, readConsent, revokeConsent, setOptionalConsent } =
      await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    await readConsent('user-1');

    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('write failed'));
    await expect(acceptConsent('user-1', true)).rejects.toThrow('write failed');
    const afterFailedAccept = readCount();
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(afterFailedAccept + 1);

    vi.mocked(SecureStore.setItemAsync).mockRejectedValueOnce(new Error('optional failed'));
    await expect(setOptionalConsent('user-1', true)).rejects.toThrow('optional failed');
    const afterFailedOptional = readCount();
    const afterFailedOptionalState = await readConsent('user-1');
    expect(afterFailedOptionalState.optional).toBe(false);
    expect(readCount()).toBe(afterFailedOptional + 1);

    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce((key: string) => {
      store.delete(key);
      return Promise.resolve();
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementationOnce(() =>
      Promise.reject(new Error('legacy delete failed'))
    );
    await expect(revokeConsent('user-1')).rejects.toThrow('legacy delete failed');
    expect(store.has(keyForTest('user-1'))).toBe(false);
    const afterFailedRevoke = readCount();
    const afterFailedRevokeState = await readConsent('user-1');
    expect(afterFailedRevokeState.mandatory).toBe(false);
    expect(readCount()).toBe(afterFailedRevoke + 2);
  });

  it('waits for queued writes before reading without entering the write chain', async () => {
    const { acceptConsent, readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    const gate = deferred<boolean>();
    const blocker = chainSave(keyForTest('user-1'), async () => {
      await gate.promise;
    });
    const queuedWrite = acceptConsent('user-1', true);
    const read = readConsent('user-1');
    let readSettled = false;
    // eslint-disable-next-line promise/prefer-await-to-then, promise/always-return
    void read.then(() => {
      readSettled = true;
    });

    await flushMicrotasks();
    expect(readCount()).toBe(0);
    expect(readSettled).toBe(false);

    gate.resolve(true);
    await Promise.all([blocker, queuedWrite]);
    expect(await read).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);
  });

  it('fences a stale in-flight read after a mutation and returns the settled state', async () => {
    const { acceptConsent, readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    const staleGate = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => staleGate.promise);

    const staleRead = readConsent('user-1');
    await flushMicrotasks();
    expect(readCount()).toBe(1);

    await acceptConsent('user-1', true);
    expect(store.get(keyForTest('user-1'))).toBe(currentRecord(true));
    const callsBeforeStaleResolve = readCount();

    staleGate.resolve(currentRecord(false));
    expect(await staleRead).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(callsBeforeStaleResolve + 1);

    const callsAfterRetry = readCount();
    await readConsent('user-1');
    expect(readCount()).toBe(callsAfterRetry);
  });

  it('rejects cache hits while locked and invalidates across lock/unlock transitions', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(true));
    await readConsent('user-1');
    expect(readCount()).toBe(1);

    setProtectedDataAvailable(false);
    await expect(readConsent('user-1')).rejects.toBeInstanceOf(ProtectedDataUnavailableError);

    setProtectedDataAvailable(true);
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);
  });

  it('fences an in-flight read across a lock transition', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(true));
    const gate = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => gate.promise);

    const read = readConsent('user-1');
    await flushMicrotasks();
    setProtectedDataAvailable(false);
    gate.resolve(currentRecord(true));
    await expect(read).rejects.toBeInstanceOf(ProtectedDataUnavailableError);

    setProtectedDataAvailable(true);
    const afterUnlock = await readConsent('user-1');
    expect(afterUnlock.mandatory).toBe(true);
  });

  it('invalidates cached and in-flight reads across auth-epoch changes', async () => {
    const { readConsent } = await import('./consent');
    store.set(keyForTest('user-1'), currentRecord(false));
    await readConsent('user-1');
    expect(readCount()).toBe(1);

    bumpAuthEpoch();
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: false,
      previousOptional: undefined,
    });
    expect(readCount()).toBe(2);

    const staleGate = deferred<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => staleGate.promise);
    const staleRead = readConsent('user-2');
    await flushMicrotasks();
    store.set(keyForTest('user-2'), currentRecord(true));
    bumpAuthEpoch();
    staleGate.resolve(currentRecord(false));

    expect(await staleRead).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
  });
});

describe('consent version migration', () => {
  beforeEach(() => {
    store.clear();
  });

  it('requires re-consent for an older record and keeps its declined choice', async () => {
    const { CURRENT_CONSENT_VERSION, hasAcceptedConsent, readConsent } = await import('./consent');
    store.set('consent-accepted-757365722d31', JSON.stringify({ v: 2, optional: false }));

    expect(CURRENT_CONSENT_VERSION).toBe(3);
    expect(await hasAcceptedConsent('user-1')).toBe(false);
    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: false,
    });
  });

  it('carries an accepted optional choice across the update', async () => {
    const { readConsent } = await import('./consent');
    store.set('consent-accepted-757365722d31', JSON.stringify({ v: 2, optional: true }));

    const state = await readConsent('user-1');
    expect(state.previousOptional).toBe(true);
  });

  it('accepting the updated screen writes the current version and drops the carried choice', async () => {
    const { CURRENT_CONSENT_VERSION, acceptConsent, readConsent } = await import('./consent');
    store.set('consent-accepted-757365722d31', JSON.stringify({ v: 2, optional: true }));

    await acceptConsent('user-1', true);

    expect(store.get('consent-accepted-757365722d31')).toBe(
      JSON.stringify({ v: CURRENT_CONSENT_VERSION, optional: true })
    );
    expect(await readConsent('user-1')).toEqual({
      mandatory: true,
      optional: true,
      previousOptional: undefined,
    });
  });

  it('treats an unreadable older record as no record', async () => {
    const { readConsent } = await import('./consent');
    // No optional field: the record cannot seed a choice.
    store.set('consent-accepted-757365722d31', '{"v":2}');

    expect(await readConsent('user-1')).toEqual({
      mandatory: false,
      optional: false,
      previousOptional: undefined,
    });
  });
});

describe('consent outcome analytics', () => {
  beforeEach(() => {
    store.clear();
    posthogMock.captureEvent.mockClear();
    posthogMock.flushLastPostHogEvent.mockClear();
    posthogMock.setReady(false);
    // Drain any pending outcome left by a previous test so this test starts clean.
    posthogMock.setReady(true);
    posthogMock.fireReady();
    posthogMock.setReady(false);
    posthogMock.captureEvent.mockClear();
    posthogMock.flushLastPostHogEvent.mockClear();
  });

  it('queues an accept outcome until the ready listener fires ready', async () => {
    const { acceptConsent } = await import('./consent');
    await acceptConsent('user-1', true);

    // Not ready: nothing captured yet.
    expect(posthogMock.captureEvent).not.toHaveBeenCalled();

    posthogMock.setReady(true);
    posthogMock.fireReady();

    expect(posthogMock.captureEvent).toHaveBeenCalledTimes(1);
    expect(posthogMock.captureEvent).toHaveBeenCalledWith('consent_outcome', {
      action: 'accepted',
      optional: true,
    });
  });

  it('clears a queued outcome so a later ready transition cannot emit it', async () => {
    const { acceptConsent, clearPendingConsentOutcome } = await import('./consent');
    await acceptConsent('user-1', true);

    // Not ready: the accept outcome is queued and nothing captured yet.
    expect(posthogMock.captureEvent).not.toHaveBeenCalled();

    // Sign-out clears the queued outcome during teardown.
    clearPendingConsentOutcome();

    posthogMock.setReady(true);
    posthogMock.fireReady();

    // The stale payload must not drain onto a later account's client.
    expect(posthogMock.captureEvent).not.toHaveBeenCalled();
  });

  it('does not capture when the ready listener fires while not ready', async () => {
    const { acceptConsent } = await import('./consent');
    await acceptConsent('user-1', true);

    posthogMock.fireReady();

    expect(posthogMock.captureEvent).not.toHaveBeenCalled();
  });

  it('does not re-queue a duplicate accept with the same optional value', async () => {
    const { acceptConsent } = await import('./consent');
    await acceptConsent('user-1', true);
    await acceptConsent('user-1', true);

    posthogMock.setReady(true);
    posthogMock.fireReady();

    expect(posthogMock.captureEvent).toHaveBeenCalledTimes(1);
    expect(posthogMock.captureEvent).toHaveBeenCalledWith('consent_outcome', {
      action: 'accepted',
      optional: true,
    });
  });

  it('queues setOptionalConsent(true) until the ready listener fires', async () => {
    const { acceptConsent, setOptionalConsent } = await import('./consent');
    await acceptConsent('user-1', false);
    posthogMock.captureEvent.mockClear();

    await setOptionalConsent('user-1', true);

    expect(posthogMock.captureEvent).not.toHaveBeenCalled();

    posthogMock.setReady(true);
    posthogMock.fireReady();

    expect(posthogMock.captureEvent).toHaveBeenCalledTimes(1);
    expect(posthogMock.captureEvent).toHaveBeenCalledWith('consent_outcome', {
      action: 'optional_changed',
      optional: true,
    });
  });

  it('setOptionalConsent(false) captures, flushes, then notifies listeners', async () => {
    const { acceptConsent, setOptionalConsent, subscribeToConsentChanges } =
      await import('./consent');
    await acceptConsent('user-1', true);
    posthogMock.captureEvent.mockClear();
    posthogMock.flushLastPostHogEvent.mockClear();

    const listener = vi.fn<() => void>();
    subscribeToConsentChanges(listener);

    await setOptionalConsent('user-1', false);

    expect(posthogMock.captureEvent).toHaveBeenCalledWith('consent_outcome', {
      action: 'optional_changed',
      optional: false,
    });
    expect(posthogMock.flushLastPostHogEvent).toHaveBeenCalledTimes(1);

    const captureCall = posthogMock.captureEvent.mock.invocationCallOrder[0];
    const flushCall = posthogMock.flushLastPostHogEvent.mock.invocationCallOrder[0];
    const listenerCall = listener.mock.invocationCallOrder[0];
    if (captureCall === undefined || flushCall === undefined || listenerCall === undefined) {
      throw new Error('expected consent change call order to be recorded');
    }
    expect(captureCall).toBeLessThan(flushCall);
    expect(flushCall).toBeLessThan(listenerCall);
  });

  it('revokeConsent captures revoked then flushes', async () => {
    const { acceptConsent, revokeConsent } = await import('./consent');
    await acceptConsent('user-1', true);
    posthogMock.captureEvent.mockClear();
    posthogMock.flushLastPostHogEvent.mockClear();

    await revokeConsent('user-1');

    expect(posthogMock.captureEvent).toHaveBeenCalledWith('consent_outcome', {
      action: 'revoked',
      optional: false,
    });
    expect(posthogMock.flushLastPostHogEvent).toHaveBeenCalledTimes(1);
  });

  it('does not capture when the optional value is unchanged', async () => {
    const { acceptConsent, setOptionalConsent } = await import('./consent');
    await acceptConsent('user-1', true);
    posthogMock.captureEvent.mockClear();
    posthogMock.flushLastPostHogEvent.mockClear();

    await setOptionalConsent('user-1', true);

    expect(posthogMock.captureEvent).not.toHaveBeenCalled();
    expect(posthogMock.flushLastPostHogEvent).not.toHaveBeenCalled();
  });

  it('does not capture when setOptionalConsent has no prior accept', async () => {
    const { setOptionalConsent } = await import('./consent');

    await setOptionalConsent('user-1', true);

    expect(posthogMock.captureEvent).not.toHaveBeenCalled();
    expect(posthogMock.flushLastPostHogEvent).not.toHaveBeenCalled();
  });
});
