import { useSyncExternalStore } from 'react';
import { z } from 'zod';

import { chainSave } from '@/lib/hooks/save-chain';
import { ProtectedDataUnavailableError } from '@/lib/protected-data';
import { USER_SESSION_TITLES_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { isKeychainInteractionRefused } from '@/lib/telemetry/secure-store-events';

/**
 * Durable record of the titles the app's own rename flow wrote for sessions
 * whose stored title the backend's placeholder pattern would otherwise
 * classify as unnamed.
 *
 * The backend names an unnamed session with a raw ISO placeholder such as
 * `New session - 2026-09-22T02:05:22.778Z`, and the rename API accepts any
 * nonblank title, so a user may choose a title that is textually identical to
 * that placeholder. Stored text alone cannot prove who wrote it, so the app
 * records the titles its rename flow wrote and never hides those as unnamed.
 * The record is persisted to the encrypted KV store (DEC-01) and hydrated at
 * module init, so it survives an app restart. A process-local map lost it on a
 * cold start and the user's own title reverted to the localized unnamed label.
 *
 * Only a placeholder-shaped title needs recording — every other title is
 * returned as-is without consulting this store — so the caller filters before
 * writing and the record stays tiny.
 *
 * The encrypted KV is loaded lazily so the synchronous store API stays free of
 * the native SQLCipher chain (and importable in node tests). Until hydration
 * completes the store is empty, so a title the user chose before the restart is
 * hidden for the first frames; `useUserSessionTitlesRevision` re-renders the
 * consumers once it lands. A read that fails is retried by the next rename and
 * never replaces the stored blob: until one succeeds the map may be missing
 * entries the blob holds, so writing it would drop them.
 */

/** Item key for the single serialized titles blob under the storage scope. */
const USER_SESSION_TITLES_ENTRY_KEY = 'entries';

const persistedTitleSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
});

const persistedTitlesSchema = z.array(persistedTitleSchema);

type UserSessionTitlesStore = {
  listeners: Set<() => void>;
  titles: Map<string, string>;
  pendingTitles: Map<string, string>;
  revision: number;
};

const STORE_KEY = '__kiloUserSessionTitlesStore__';
type LegacyUserSessionTitlesStore = Omit<UserSessionTitlesStore, 'pendingTitles'> & {
  pendingTitles?: Map<string, string>;
};
const globalScope = globalThis as typeof globalThis & {
  [STORE_KEY]?: LegacyUserSessionTitlesStore;
};
const existingStore = globalScope[STORE_KEY];
const store: UserSessionTitlesStore =
  existingStore === undefined
    ? {
        listeners: new Set<() => void>(),
        titles: new Map<string, string>(),
        pendingTitles: new Map<string, string>(),
        revision: 0,
      }
    : {
        listeners: existingStore.listeners,
        titles: existingStore.titles,
        // A global store preserved across Fast Refresh or a module reload may
        // predate the in-flight overlay and lack `pendingTitles`.
        pendingTitles: existingStore.pendingTitles ?? new Map<string, string>(),
        revision: existingStore.revision,
      };
globalScope[STORE_KEY] = store;

// ── Encrypted KV (lazy) ─────────────────────────────────────────────────────

/** The three encrypted-KV calls this module uses, kept structural so the lazy
 * import never pulls the native SQLCipher chain into this module's types. */
type UserSessionTitlesKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
};

let kvModulePromise: Promise<UserSessionTitlesKv | null> | null = null;

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize the lazy import synchronously before any await; the awaits live inside the memoized import chain (same pattern as openDatabase in encrypted-kv.ts)
async function loadKv(): Promise<UserSessionTitlesKv | null> {
  kvModulePromise ??= (async () => {
    try {
      return await import('@/lib/persist/encrypted-kv');
    } catch {
      // The native SQLCipher chain cannot load in a node test environment.
      // Treat it as "KV unavailable": the in-memory store stays authoritative.
      return null;
    }
  })();
  return kvModulePromise;
}

// ── Persistence ─────────────────────────────────────────────────────────────

function serializeTitles(): string {
  const titles: { sessionId: string; title: string }[] = [];
  for (const [sessionId, title] of store.titles) {
    titles.push({ sessionId, title });
  }
  return JSON.stringify(titles);
}

async function writeTitlesSafely(serialized: string): Promise<void> {
  const kv = await loadKv();
  if (!kv) {
    return;
  }
  try {
    await kv.setItem(USER_SESSION_TITLES_KEY, USER_SESSION_TITLES_ENTRY_KEY, serialized);
  } catch {
    // Swallow: a failed write keeps the in-memory store authoritative and the
    // next remember retries the whole blob.
  }
}

// Writes are chained through `chainSave` so the last remember lands last; each
// write is fire-and-forget and never rejects.
let lastWrite: Promise<void> | null = null;

function persistTitles(): void {
  lastWrite = chainSave(USER_SESSION_TITLES_KEY, async () => {
    // Read before writing, and read again rather than awaiting the remembered
    // promise: `hydrate` re-arms itself after a failed read, so this write
    // retries the read instead of leaving the blob frozen for the module's
    // life. A remember that lands during the hydration window must not
    // overwrite the persisted blob before the hydrated titles are applied, or
    // it erases other sessions' titles.
    await hydrate();
    if (!hydratedUnderEpoch) {
      // The blob has never been read on this account boundary, so the map may
      // be missing entries it holds. Skipping the write keeps them; the next
      // rename retries the read and persists then.
      return;
    }
    const serialized = serializeTitles();
    await writeTitlesSafely(serialized);
  });
}

// ── Hydration ───────────────────────────────────────────────────────────────

function parseTitles(raw: string): { sessionId: string; title: string }[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = persistedTitlesSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function applyHydratedTitles(raw: string): boolean {
  const titles = parseTitles(raw);
  if (!titles) {
    return false;
  }
  let applied = false;
  for (const entry of titles) {
    // A rename that landed after hydration began must win over the stale
    // persisted entry: a present in-memory entry means this session already
    // changed this run, so the persisted snapshot is out of date.
    if (!store.titles.has(entry.sessionId)) {
      store.titles.set(entry.sessionId, entry.title);
      applied = true;
    }
  }
  return applied;
}

let hydrationPromise: Promise<void> | null = null;

// Set only by a read that returned under the current account boundary. The
// in-memory map is the whole record only once that happened: before it, the
// map may be missing entries the persisted blob holds, so a write that
// replaces the blob would drop them.
let hydratedUnderEpoch = false;

// Bumped at every account boundary so a hydration already in flight cannot
// apply a read that started before the clear. Without it, a `getItem` that
// resolves after `clearUserSessionTitles` would repopulate the emptied map
// with the signed-out account's entries, and the next account's remember would
// serialize those stale ids back to the shared KV scope.
let hydrationEpoch = 0;

// Identifies the attempt currently memoized in `hydrationPromise`, so a failed
// attempt re-arms hydration only while it is still the current one.
let hydrationAttempt = 0;

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize hydration synchronously before any await; the awaits live inside the memoized hydration chain (same pattern as openDatabase in encrypted-kv.ts)
async function hydrate(): Promise<void> {
  if (hydrationPromise) {
    return hydrationPromise;
  }
  const epoch = hydrationEpoch;
  hydrationAttempt += 1;
  const attempt = hydrationAttempt;
  const next = (async () => {
    const kv = await loadKv();
    if (!kv) {
      return;
    }
    try {
      const raw = await kv.getItem(USER_SESSION_TITLES_KEY, USER_SESSION_TITLES_ENTRY_KEY);
      // The account boundary cleared the store while this read was in flight:
      // the blob belongs to the signed-out account, so drop it.
      if (epoch !== hydrationEpoch) {
        return;
      }
      // The read returned, so the map now holds everything the blob does — or
      // the blob was empty/unreadable as data, which the map may replace.
      hydratedUnderEpoch = true;
      if (raw !== null && applyHydratedTitles(raw)) {
        // A restored title changes what a row or header renders: notify
        // subscribers so they re-render and re-evaluate their title.
        bumpRevision();
      }
    } catch (error) {
      // Unreadable KV: start empty and leave the store not-known-hydrated, so
      // no write replaces the blob this read never saw. Re-arming hydration
      // makes the next rename read again instead of reusing this failure for
      // the life of the module.
      if (hydrationAttempt === attempt) {
        hydrationPromise = null;
      }
      if (error instanceof ProtectedDataUnavailableError || isKeychainInteractionRefused(error)) {
        return;
      }
      captureTelemetry({
        error,
        level: 'warning',
        tags: { 'error.subsystem': 'session_titles', 'error.operation': 'hydrate' },
        fingerprint: ['session-titles-hydrate-failure'],
      });
    }
  })();
  hydrationPromise = next;
  return next;
}

// Hydrate at module init, before the first read. The store stays empty until
// this completes, so a title chosen before the restart stays hidden in the
// meantime; a consumer subscribed to the revision repaints when it lands.
void hydrate();

// ── Store ───────────────────────────────────────────────────────────────────

function bumpRevision(): void {
  store.revision += 1;
  // Isolate subscribers: one throwing listener must not prevent the rest from
  // being notified of the revision change.
  for (const listener of store.listeners) {
    try {
      listener();
    } catch {
      // A subscriber's own error must not break store notification.
    }
  }
}

function commit(): void {
  bumpRevision();
  persistTitles();
}

export function subscribe(listener: () => void): () => void {
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getRevisionSnapshot(): number {
  return store.revision;
}

/**
 * Server snapshot for `useSyncExternalStore`. Stable across calls so the hook
 * is SSR / RN-safe; the real revision is read on the client.
 */
function getServerSnapshot(): number {
  return 0;
}

/** Record one title the app's rename flow wrote for `sessionId`. */
export function rememberUserSessionTitle(sessionId: string, title: string): void {
  if (store.titles.get(sessionId) === title) {
    return;
  }
  store.titles.set(sessionId, title);
  commit();
}

/**
 * Remember a title for an in-flight rename without writing it to the durable
 * record. The optimistic cache update shows the attempted title immediately;
 * this in-memory overlay keeps a placeholder-shaped one from being hidden as
 * unnamed while the request settles. Drop it with `clearPendingUserSessionTitle`
 * if the rename is rejected.
 */
export function setPendingUserSessionTitle(sessionId: string, title: string): void {
  if (store.pendingTitles.get(sessionId) === title) {
    return;
  }
  store.pendingTitles.set(sessionId, title);
  bumpRevision();
}

/** Drop the in-flight title for `sessionId`, optionally only if it still matches. */
export function clearPendingUserSessionTitle(sessionId: string, expectedTitle?: string): void {
  const pending = store.pendingTitles.get(sessionId);
  if (pending === undefined || (expectedTitle !== undefined && pending !== expectedTitle)) {
    return;
  }
  store.pendingTitles.delete(sessionId);
  bumpRevision();
}

/** The recorded or in-flight user title for `sessionId`, or undefined when none is stored. */
export function getUserSessionTitle(sessionId: string): string | undefined {
  return store.pendingTitles.get(sessionId) ?? store.titles.get(sessionId);
}

/**
 * Whether `title` matches either the durable record or the in-flight attempt
 * for `sessionId`. Both are checked so an in-flight attempt does not hide a
 * previously confirmed placeholder title before the optimistic cache lands.
 */
export function matchesUserSessionTitle(sessionId: string, title: string): boolean {
  return store.titles.get(sessionId) === title || store.pendingTitles.get(sessionId) === title;
}

/**
 * Sign-out cleanup: drop every recorded title from memory and from the
 * encrypted KV.
 *
 * Titles carry the signed-out account's session ids, so they must not survive
 * the teardown — the next account hydrating this scope would read the previous
 * user's ids. The delete is chained through the same FIFO as the writes so a
 * queued remember cannot re-persist the blob afterwards, and hydration is
 * re-armed so the next account does not read the cleared blob through the
 * settled promise of this run. The hydration epoch is bumped first so a read
 * already in flight cannot repopulate the map after the wipe.
 *
 * Best effort: a storage failure is swallowed so it can never abort sign-out.
 */
export async function clearUserSessionTitles(): Promise<void> {
  // Invalidate any hydration in flight before wiping: its KV read may resolve
  // after this clear and would otherwise restore the signed-out account's
  // entries into the now-empty map.
  hydrationEpoch += 1;
  store.titles.clear();
  store.pendingTitles.clear();
  bumpRevision();
  lastWrite = chainSave(USER_SESSION_TITLES_KEY, async () => {
    const kv = await loadKv();
    if (!kv) {
      return;
    }
    try {
      await kv.clearScope(USER_SESSION_TITLES_KEY);
    } catch {
      // Swallow: the in-memory store is already empty.
    }
  });
  await lastWrite;
  // Re-arm hydration so the next account does not read the cleared blob
  // through the settled promise of this run, and require its own read before
  // any write replaces the blob.
  hydrationPromise = null;
  hydratedUnderEpoch = false;
}

/**
 * Subscribe a component to the record's revision counter. When the revision
 * changes, the component re-renders and re-evaluates `namedSessionTitle` for
 * its session.
 */
export function useUserSessionTitlesRevision(): number {
  return useSyncExternalStore(subscribe, getRevisionSnapshot, getServerSnapshot);
}

// ── Seams the suite drives directly ─────────────────────────────────────────

/**
 * Seam for the suite: clear the records in memory and reset the revision
 * counter so each case starts from a known state. Mirrors
 * `__resetSessionAttentionForTests` in `session-attention.ts`; no product path
 * calls it.
 */
export function __resetUserSessionTitlesForTests(): void {
  store.titles.clear();
  store.pendingTitles.clear();
  store.revision = 0;
  // Invalidate any hydration left in flight by the previous case.
  hydrationEpoch += 1;
  hydrationPromise = null;
  hydratedUnderEpoch = false;
  lastWrite = null;
}

/** Seam for the suite: re-run hydration (a simulated restart) and return its promise. */
export async function __hydrateUserSessionTitlesForTests(): Promise<void> {
  hydrationPromise = null;
  await hydrate();
}

/** Seam for the suite: await every queued fire-and-forget KV write. */
export async function __flushUserSessionTitlesWritesForTests(): Promise<void> {
  if (lastWrite) {
    await lastWrite;
  }
}

/** Seam for the suite: the recorded title for a session, or undefined when none. */
export function __peekUserSessionTitleForTests(sessionId: string): string | undefined {
  return store.titles.get(sessionId);
}
