import { writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  deleteStoredValueWithRetry,
  readStoredValueForUpdate,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { reportableError } from '@/lib/telemetry/reportable-error';

import { type LegacyMigrationStatus } from './pr-review-store-fence';
import {
  clearClearFence,
  markLegacyMigration,
  readLegacyMigrationMarker,
  type RecentPrsKv,
  recentsStoreFence,
  writeClearFence,
} from './recent-prs-fence';
import {
  parseRecents,
  RECENT_PR_LIMIT,
  type RecentPr,
  recentPrKey,
  type RecentPrRef,
  RECENTS_ENTRY_KEY,
  toJsonString,
} from './recent-prs-model';

export { providerRefFromRecentPr, type RecentPr, type RecentPrRef } from './recent-prs-model';
export { recentPrKey };

let kvModulePromise: Promise<RecentPrsKv | null> | null = null;

function loadKv(): Promise<RecentPrsKv | null> {
  kvModulePromise ??= (async (): Promise<RecentPrsKv | null> => {
    try {
      return await import('@/lib/persist/encrypted-kv');
    } catch {
      // The native SQLCipher chain cannot load in a node test environment.
      // Runtime failures never fall back to SecureStore for recents.
      return null;
    }
  })();
  return kvModulePromise;
}

const storeFence = recentsStoreFence;

const recentPrChangeListeners = new Set<() => void>();

/**
 * Subscribes to writes of the stored recents list. The index sync uses this to
 * refresh after a PR is opened, removed, marked failed or cleared, without
 * watching unrelated query-cache traffic.
 */
export function subscribeRecentPrsChanges(listener: () => void): () => void {
  recentPrChangeListeners.add(listener);
  return () => {
    recentPrChangeListeners.delete(listener);
  };
}

function notifyRecentPrsChanged(): void {
  for (const listener of recentPrChangeListeners) {
    try {
      listener();
    } catch {
      // The write already landed; a stale subscriber must not turn it into a
      // failure for the caller.
    }
  }
}

type RecentPrsRead =
  | { readonly status: 'ok'; readonly recents: RecentPr[] }
  | { readonly status: 'unreadable' };

function reportKvFailure(operation: 'read' | 'write', error: unknown): void {
  captureTelemetry({
    error: reportableError(error),
    level: 'warning',
    tags: { 'error.subsystem': 'recent-prs', 'error.operation': operation },
    fingerprint: [`recent-prs-${operation}-failure`],
  });
}

// Runs inside the per-key chain slot (a write's own slot or the read's
// migration slot), so the legacy blob migrates at most once and never
// overwrites newer KV state.
async function migrateLegacyValue(
  kv: RecentPrsKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (storeFence.isLegacyMigrationDone() || storeFence.isFenced(startClearEpoch)) {
    return 'ok';
  }
  const read = await readStoredValueForUpdate(PR_REVIEW_RECENTS_KEY);
  if (read.status === 'unreadable') {
    return 'unreadable';
  }
  if (storeFence.isFenced(startClearEpoch)) {
    return 'ok';
  }
  if (read.value === null || read.value.length === 0) {
    storeFence.markLegacyMigrationDone();
    return 'ok';
  }
  const marker = await readLegacyMigrationMarker(kv);
  if (marker === 'unreadable') {
    return 'error';
  }
  if (marker === 'present') {
    storeFence.markLegacyMigrationDone();
    return 'ok';
  }
  if (storeFence.isFenced(startClearEpoch)) {
    return 'ok';
  }
  const legacyRecents = parseRecents(read.value).slice(0, RECENT_PR_LIMIT);
  try {
    const existing = await kv.getItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY);
    if (storeFence.isFenced(startClearEpoch)) {
      return 'ok';
    }
    if (existing === null) {
      await kv.setItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY, toJsonString(legacyRecents));
    }
  } catch {
    return 'error';
  }
  if (storeFence.isFenced(startClearEpoch)) {
    return 'ok';
  }
  try {
    await deleteStoredValueWithRetry(PR_REVIEW_RECENTS_KEY);
  } catch {
    // The recents landed in KV; record a durable marker so a failed legacy-key
    // delete cannot replay this blob over newer state on the next launch.
    if (storeFence.isFenced(startClearEpoch)) {
      return 'ok';
    }
    if (!(await markLegacyMigration(kv))) {
      return 'error';
    }
  }
  if (storeFence.isFenced(startClearEpoch)) {
    return 'ok';
  }
  storeFence.markLegacyMigrationDone();
  return 'ok';
}

function migrateLegacyForRead(
  kv: RecentPrsKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  return storeFence.migrateLegacyForRead(startClearEpoch, () =>
    chainSave(PR_REVIEW_RECENTS_KEY, () => migrateLegacyValue(kv, startClearEpoch))
  );
}

async function readRecentsFromKv(kv: RecentPrsKv, startClearEpoch: number): Promise<RecentPrsRead> {
  if (storeFence.isFenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  let raw: string | null = null;
  try {
    raw = await kv.getItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY);
  } catch (error) {
    reportKvFailure('read', error);
    return { status: 'unreadable' };
  }
  if (storeFence.isFenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  return { status: 'ok', recents: parseRecents(raw) };
}

async function readRecents(): Promise<RecentPrsRead> {
  if (storeFence.isClearLatched() || storeFence.isClearInFlight()) {
    return { status: 'unreadable' };
  }
  const startClearEpoch = storeFence.getClearEpoch();
  const kv = await loadKv();
  if (!kv || storeFence.isFenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  if (
    (await storeFence.isClearBlocked(startClearEpoch, kv)) ||
    storeFence.isFenced(startClearEpoch)
  ) {
    return { status: 'unreadable' };
  }
  const migration = await migrateLegacyForRead(kv, startClearEpoch);
  if (migration !== 'ok') {
    return { status: 'unreadable' };
  }
  return readRecentsFromKv(kv, startClearEpoch);
}

async function writeRecents(
  kv: RecentPrsKv,
  recents: RecentPr[],
  startClearEpoch: number
): Promise<boolean> {
  if (storeFence.isFenced(startClearEpoch)) {
    return false;
  }
  try {
    await kv.setItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY, toJsonString(recents));
  } catch (error) {
    reportKvFailure('write', error);
    return false;
  }
  return !storeFence.isFenced(startClearEpoch);
}

export async function getRecentPrs(): Promise<RecentPr[]> {
  const read = await readRecents();
  return read.status === 'ok' ? read.recents : [];
}

/**
 * The recents for the OS search index. `undefined` means the read failed; the
 * index must then claim no recents scope, because a read that did not happen
 * is not evidence that an indexed entry is gone.
 */
export function getRecentPrsForIndex(): Promise<RecentPr[] | undefined> {
  return readRecentsForUpdate();
}

/**
 * The recents for a read-modify-write. `undefined` means the read failed and
 * the caller must abort rather than persist a list that never contained the
 * stored entries. A successful read of nothing stored is `[]`.
 */
async function readRecentsForUpdate(): Promise<RecentPr[] | undefined> {
  const read = await readRecents();
  return read.status === 'unreadable' ? undefined : read.recents;
}

function notifyRecentPrsChangedIfCurrent(startClearEpoch: number): void {
  if (!storeFence.isFenced(startClearEpoch)) {
    notifyRecentPrsChanged();
  }
}

async function mutateRecents(mutate: (recents: RecentPr[]) => RecentPr[] | null): Promise<void> {
  if (storeFence.isClearLatched()) {
    return;
  }
  const startClearEpoch = storeFence.getClearEpoch();
  await writeAccountMetadata(PR_REVIEW_RECENTS_KEY, async () => {
    if (storeFence.isFenced(startClearEpoch)) {
      return;
    }
    const kv = await loadKv();
    if (!kv || storeFence.isFenced(startClearEpoch)) {
      return;
    }
    if (
      (await storeFence.isClearBlocked(startClearEpoch, kv)) ||
      storeFence.isFenced(startClearEpoch)
    ) {
      return;
    }
    const migration = await migrateLegacyValue(kv, startClearEpoch);
    if (migration !== 'ok') {
      return;
    }
    const existing = await readRecentsFromKv(kv, startClearEpoch);
    if (existing.status !== 'ok') {
      return;
    }
    const next = mutate(existing.recents);
    if (next !== null && (await writeRecents(kv, next, startClearEpoch))) {
      notifyRecentPrsChangedIfCurrent(startClearEpoch);
    }
  });
}

/**
 * Inserts/updates a recent PR entry, moves it to the front, and trims the
 * list to the most recent RECENT_PR_LIMIT. The whole entry is replaced (no
 * field merge), so `lastResult: 'ok'` clears a previously failed entry.
 */
export function upsertRecentPr(entry: RecentPr): Promise<void> {
  return mutateRecents(existing => {
    const incomingKey = recentPrKey(entry);
    const filtered = existing.filter(item => recentPrKey(item) !== incomingKey);
    return [entry, ...filtered].slice(0, RECENT_PR_LIMIT);
  });
}

/**
 * Removes one entry by identity. A missing key is a no-op.
 */
export function removeRecentPr(ref: RecentPrRef): Promise<void> {
  const targetKey = recentPrKey(ref);
  return mutateRecents(existing => existing.filter(item => recentPrKey(item) !== targetKey));
}

/**
 * Marks an EXISTING entry as `'failed'`. It never creates an entry — a missing
 * key is a no-op, so a never-authorized PR cannot enter recents. The array
 * order is untouched so marking a row failed never reorders the list.
 */
export function markRecentPrFailed(ref: RecentPrRef): Promise<void> {
  const targetKey = recentPrKey(ref);
  return mutateRecents(existing => {
    let found = false;
    for (const item of existing) {
      if (recentPrKey(item) === targetKey) {
        item.lastResult = 'failed';
        found = true;
      }
    }
    return found ? existing : null;
  });
}

export async function clearRecentPrs(): Promise<void> {
  // Fence first: a concurrent read must not return the prior account's entries
  // while deletion is in flight, and a concurrent migration must not
  // repopulate the scope.
  storeFence.beginClear();
  try {
    await chainSave(PR_REVIEW_RECENTS_KEY, async () => {
      const kv = await loadKv();
      const failures: Error[] = [];
      let legacyDeleteFailed = false;
      const recordFailure = (error: unknown): void => {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      };
      if (!kv) {
        recordFailure(new Error('encrypted-kv unavailable'));
      } else {
        try {
          await storeFence.clearKvScopeWithRetry(kv);
        } catch (error) {
          recordFailure(error);
        }
      }
      try {
        await deleteStoredValueWithRetry(PR_REVIEW_RECENTS_KEY);
      } catch (error) {
        recordFailure(error);
        legacyDeleteFailed = true;
      }
      const failure = failures.at(0);
      if (failure !== undefined) {
        // Fail closed in this process and persist the fence for the next
        // launch: the surviving entries belong to the cleared account, and a
        // surviving legacy blob must never migrate into the cleared scope.
        storeFence.blockClear();
        const clearFencePersisted = await writeClearFence(kv);
        let legacyMarkerPersisted = true;
        if (legacyDeleteFailed) {
          legacyMarkerPersisted = await markLegacyMigration(kv);
        }
        if (!clearFencePersisted || !legacyMarkerPersisted) {
          captureTelemetry({
            error: new Error('recent-prs clear fence could not be persisted'),
            level: 'warning',
            tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear-fence' },
            fingerprint: ['recent-prs-clear-fence-failure'],
          });
        }
        captureTelemetry({
          error: failure,
          level: 'warning',
          tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
          fingerprint: ['recent-prs-clear-failure'],
        });
        throw failure;
      }
      // Both durable deletions landed; release the fence and remove its
      // markers. A refused marker removal leaves the fence in place, so the
      // fence check stays unchecked: the next read or mutation retries
      // removal instead of writing new entries under the surviving fence.
      const fenceCleared = await clearClearFence(kv);
      storeFence.releaseClear(fenceCleared);
      if (!fenceCleared) {
        captureTelemetry({
          error: new Error('recent-prs clear fence could not be removed'),
          level: 'warning',
          tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear-fence' },
          fingerprint: ['recent-prs-clear-fence-removal-failure'],
        });
      }
    });
  } finally {
    storeFence.endClear();
  }
  notifyRecentPrsChanged();
}

/**
 * For tests: drop the process-lifetime migration and clear-fence state so a
 * test that swaps the fake stores gets a fresh read.
 */
export function resetRecentPrsCacheForTests(): void {
  storeFence.resetForTests();
  kvModulePromise = null;
}
