/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The session-user-titles module lazy-loads the native encrypted-kv chain; the
// fake below is an in-memory Map-backed KV so persistence tests run in node.
const kvStore = new Map<string, string>();

const kvMock = vi.hoisted(() => ({
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
  clearScope: vi.fn(async (_scope: string): Promise<void> => undefined),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

/* eslint-disable import/first */
import { USER_SESSION_TITLES_KEY } from '@/lib/storage-keys';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';
import { namedSessionTitle } from './session-detail-rename-state';
import {
  __flushUserSessionTitlesWritesForTests,
  __hydrateUserSessionTitlesForTests,
  __peekUserSessionTitleForTests,
  __resetUserSessionTitlesForTests,
  clearUserSessionTitles,
  getRevisionSnapshot,
  getUserSessionTitle,
  rememberUserSessionTitle,
  subscribe,
} from './session-user-titles';
/* eslint-enable import/first */

// Matches the module's internal item key for the single entries blob.
const TITLES_ENTRY_KEY = 'entries';

const PLACEHOLDER = 'New session - 2026-09-22T02:05:22.778Z';

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

/** A promise whose settlement the test controls, for holding a KV read open. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let settle: ((value: T) => void) | undefined = undefined;
  const promise = new Promise<T>(resolve => {
    settle = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      settle?.(value);
    },
  };
}

function storedBlobEntries(): { sessionId: string; title: string }[] {
  const raw = kvStore.get(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY));
  return raw ? (JSON.parse(raw) as { sessionId: string; title: string }[]) : [];
}

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  __resetUserSessionTitlesForTests();
  kvMock.getItem.mockImplementation(async (scope, k) => kvStore.get(storageKey(scope, k)) ?? null);
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), v);
  });
  kvMock.clearScope.mockImplementation(async scope => {
    for (const key of kvStore.keys()) {
      if (key.startsWith(`${scope}\u0000`)) {
        kvStore.delete(key);
      }
    }
  });
});

afterEach(async () => {
  await __flushUserSessionTitlesWritesForTests();
  setTelemetrySink(null);
});

describe('session-user-titles durable record', () => {
  it('persists a remembered title and restores it on a simulated restart', async () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();

    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-renamed', title: PLACEHOLDER }]);

    // Simulate a cold relaunch: drop the in-memory map and hydrate again.
    __resetUserSessionTitlesForTests();
    expect(getUserSessionTitle('ses-renamed')).toBeUndefined();

    await __hydrateUserSessionTitlesForTests();
    expect(getUserSessionTitle('ses-renamed')).toBe(PLACEHOLDER);
  });

  it('keeps a restored title visible through namedSessionTitle', async () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();

    __resetUserSessionTitlesForTests();
    await __hydrateUserSessionTitlesForTests();

    expect(namedSessionTitle(PLACEHOLDER, 'ses-renamed')).toBe(PLACEHOLDER);
    expect(namedSessionTitle(PLACEHOLDER, 'ses-fresh')).toBeUndefined();
  });

  it('notifies subscribers when a hydrated title lands', async () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();

    __resetUserSessionTitlesForTests();
    let notified = false;
    const unsubscribe = subscribe(() => {
      notified = true;
    });
    const revisionBefore = getRevisionSnapshot();

    await __hydrateUserSessionTitlesForTests();

    expect(notified).toBe(true);
    expect(getRevisionSnapshot()).toBeGreaterThan(revisionBefore);
    unsubscribe();
  });

  it('does not bump the revision for a title already recorded this run', () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    const revision = getRevisionSnapshot();
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    expect(getRevisionSnapshot()).toBe(revision);
  });

  it('rolls back a remembered title to the previous record and persists it', async () => {
    const previous = 'New session - 2020-01-01T00:00:00.000Z';
    rememberUserSessionTitle('ses-renamed', previous);
    await __flushUserSessionTitlesWritesForTests();

    const rollback = rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    expect(getUserSessionTitle('ses-renamed')).toBe(PLACEHOLDER);

    rollback();
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('ses-renamed')).toBe(previous);
    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-renamed', title: previous }]);
  });

  it('removes an optimistic entry on rollback when none was previously recorded', async () => {
    const rollback = rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-renamed', title: PLACEHOLDER }]);

    rollback();
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('ses-renamed')).toBeUndefined();
    expect(storedBlobEntries()).toEqual([]);
  });

  it('does not write or bump the revision when rolling back an unchanged entry', async () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    const revision = getRevisionSnapshot();
    const writesBefore = kvMock.setItem.mock.calls.length;

    const rollback = rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    rollback();
    await __flushUserSessionTitlesWritesForTests();

    expect(getRevisionSnapshot()).toBe(revision);
    expect(kvMock.setItem.mock.calls.length).toBe(writesBefore);
  });

  it('makes rollback a no-op after an account boundary or a later rename', async () => {
    const clearedRollback = rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await clearUserSessionTitles();
    clearedRollback();
    await __flushUserSessionTitlesWritesForTests();
    expect(getUserSessionTitle('ses-renamed')).toBeUndefined();
    expect(storedBlobEntries()).toEqual([]);

    const staleRollback = rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    const later = 'New session - 2021-01-01T00:00:00.000Z';
    rememberUserSessionTitle('ses-renamed', later);
    staleRollback();
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('ses-renamed')).toBe(later);
    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-renamed', title: later }]);
  });

  it('ignores a corrupt persisted blob', async () => {
    kvStore.set(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY), '{not json');
    await __hydrateUserSessionTitlesForTests();
    expect(__peekUserSessionTitleForTests('ses-renamed')).toBeUndefined();
  });

  it('ignores persisted entries that do not match the schema', async () => {
    kvStore.set(
      storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY),
      JSON.stringify([{ sessionId: 'ses-1' }, { title: PLACEHOLDER }])
    );
    await __hydrateUserSessionTitlesForTests();
    expect(__peekUserSessionTitleForTests('ses-1')).toBeUndefined();
  });

  it('lets a remember during the hydration window win over the stale blob', async () => {
    kvStore.set(
      storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY),
      JSON.stringify([
        { sessionId: 'ses-renamed', title: 'New session - 2020-01-01T00:00:00.000Z' },
      ])
    );

    const hydration = __hydrateUserSessionTitlesForTests();
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await hydration;
    await __flushUserSessionTitlesWritesForTests();

    expect(getUserSessionTitle('ses-renamed')).toBe(PLACEHOLDER);
    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-renamed', title: PLACEHOLDER }]);
  });

  it('drops memory and storage at an account boundary', async () => {
    rememberUserSessionTitle('ses-renamed', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    expect(storedBlobEntries()).toHaveLength(1);

    await clearUserSessionTitles();

    expect(getUserSessionTitle('ses-renamed')).toBeUndefined();
    expect(kvStore.get(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY))).toBeUndefined();
    expect(kvMock.clearScope).toHaveBeenCalledWith(USER_SESSION_TITLES_KEY);
  });

  it('does not repopulate the store when hydration lands after an account-boundary clear', async () => {
    const staleBlob = JSON.stringify([{ sessionId: 'ses-old', title: PLACEHOLDER }]);
    const pendingRead = deferred<string | null>();
    kvMock.getItem.mockImplementationOnce(async () => pendingRead.promise);

    // Hydration (module-init shape) is in flight and its KV read has not
    // resolved yet when the account boundary clears the store.
    const hydration = __hydrateUserSessionTitlesForTests();
    await clearUserSessionTitles();

    // The in-flight read now resolves with the signed-out account's blob.
    pendingRead.resolve(staleBlob);
    await hydration;

    expect(getUserSessionTitle('ses-old')).toBeUndefined();

    // The next account's remember must not serialize the stale id back to KV.
    rememberUserSessionTitle('ses-new', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    expect(storedBlobEntries()).toEqual([{ sessionId: 'ses-new', title: PLACEHOLDER }]);
  });

  it('retries a failed read on the next rename and keeps the persisted entries', async () => {
    const persisted = [
      { sessionId: 'ses-a', title: PLACEHOLDER },
      { sessionId: 'ses-b', title: 'New session - 2021-01-01T00:00:00.000Z' },
    ];
    kvStore.set(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY), JSON.stringify(persisted));
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    kvMock.getItem.mockRejectedValueOnce(new Error('kv unavailable'));

    // The read fails, so the store stays empty — and the failure is reported
    // once, at warning level, on the hydration operation.
    await __hydrateUserSessionTitlesForTests();
    expect(getUserSessionTitle('ses-a')).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'warning',
      tags: { 'error.subsystem': 'session_titles', 'error.operation': 'hydrate' },
    });

    // The next rename reads again before it writes, so the blob keeps the two
    // entries the failed read never returned instead of being replaced by a
    // map that only holds the new title.
    rememberUserSessionTitle('ses-c', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();

    expect(kvMock.getItem).toHaveBeenCalledTimes(2);
    // Map order is not the record's contract, so compare contents.
    const stored = storedBlobEntries();
    expect(stored).toHaveLength(3);
    expect(stored).toEqual(
      expect.arrayContaining([...persisted, { sessionId: 'ses-c', title: PLACEHOLDER }])
    );
    expect(getUserSessionTitle('ses-a')).toBe(PLACEHOLDER);
    // The retried read succeeded, so it reported nothing further.
    expect(events).toHaveLength(1);
  });

  it('defers a locked keychain read without reporting or replacing the saved titles', async () => {
    const existing = JSON.stringify([{ sessionId: 'ses-old', title: PLACEHOLDER }]);
    kvStore.set(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY), existing);
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    kvMock.getItem.mockRejectedValueOnce(
      new Error(
        "Calling the 'getValueWithKeyAsync' function has failed\n→ Caused by: User interaction is not allowed."
      )
    );

    await __hydrateUserSessionTitlesForTests();
    expect(events).toEqual([]);
    expect(kvStore.get(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY))).toBe(existing);

    rememberUserSessionTitle('ses-new', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();
    expect(getUserSessionTitle('ses-old')).toBe(PLACEHOLDER);
  });

  it('leaves the persisted blob alone while every read keeps failing', async () => {
    const existing = JSON.stringify([{ sessionId: 'ses-a', title: PLACEHOLDER }]);
    kvStore.set(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY), existing);
    kvMock.getItem.mockRejectedValue(new Error('kv unavailable'));

    rememberUserSessionTitle('ses-b', PLACEHOLDER);
    await __flushUserSessionTitlesWritesForTests();

    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(kvStore.get(storageKey(USER_SESSION_TITLES_KEY, TITLES_ENTRY_KEY))).toBe(existing);
    // The title is still recorded for this run: only its persistence waits.
    expect(getUserSessionTitle('ses-b')).toBe(PLACEHOLDER);
  });
});
