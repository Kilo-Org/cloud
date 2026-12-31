import { writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  deleteStoredValueWithRetry,
  readStoredValueForUpdate,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { reportableError } from '@/lib/telemetry/reportable-error';

import {
  clearClearFence,
  clearedScopeStatus,
  createPrReviewFenceStore,
  markLegacyMigration,
  readClearFence,
  readLegacyMigrationMarker,
  type RecentPrsKv,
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

const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;
const FENCE_STORE = createPrReviewFenceStore(PR_REVIEW_RECENTS_KEY);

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

// Account-boundary epoch: `clearRecentPrs` bumps it synchronously so any read,
// migration, or queued mutation started before a clear discards its work.
let clearEpoch = 0;
let clearsInFlight = 0;
// Fail-closed latch for a clear that could not confirm both deletions.
// eslint-disable-next-line typescript/no-inferrable-types -- explicit boolean keeps the mutable latch from narrowing to false across awaits
let clearBlocked: boolean = false;
// eslint-disable-next-line typescript/no-inferrable-types -- explicit boolean keeps the mutable flag from narrowing to false across awaits
let legacyMigrationDone: boolean = false;
let legacyMigrationPromise: Promise<LegacyMigrationStatus> | null = null;
// Whether the durable clear-pending marker has been checked for this process
// (or superseded by a successful clear). Absence is memoized so hot reads do
// not hit the keychain; a later clear resets it.
let clearMarkerChecked = false;

// Single-flight reconciliation of a durable clear fence. Concurrent readers
// and mutations share one in-flight check so a mutation cannot clear a stale
// fence and publish a new entry while another caller's reconciliation is still
// inspecting the scope and would misread that entry as surviving prior-account
// data and latch `clearBlocked`.
type ClearFenceReconciliation = {
  readonly epoch: number;
  readonly promise: Promise<boolean>;
};
let clearFenceReconciliation: ClearFenceReconciliation | null = null;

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

type LegacyMigrationStatus = 'ok' | 'unreadable' | 'error';

function reportKvFailure(operation: 'read' | 'write', error: unknown): void {
  captureTelemetry({
    error: reportableError(error),
    level: 'warning',
    tags: { 'error.subsystem': 'recent-prs', 'error.operation': operation },
    fingerprint: [`recent-prs-${operation}-failure`],
  });
}

function fenced(startClearEpoch: number): boolean {
  return startClearEpoch !== clearEpoch || clearBlocked || clearsInFlight > 0;
}

async function reconcileClearFence(
  startClearEpoch: number,
  kv: RecentPrsKv | null
): Promise<boolean> {
  const fence = await readClearFence(kv, FENCE_STORE);
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  if (fence === 'unreadable') {
    // The fence cannot prove the previous clear landed; fail closed and retry
    // the read on a later call.
    return true;
  }
  if (fence === 'absent') {
    clearMarkerChecked = true;
    return false;
  }
  // A fence survived. If the data it guarded is actually gone, the clear
  // landed (only its marker outlived it) and the stale fence must not block
  // the next account's reads; remove it and continue.
  const cleared = await clearedScopeStatus(kv, FENCE_STORE);
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  if (clearBlocked || clearMarkerChecked) {
    return clearBlocked;
  }
  if (cleared === 'unreadable') {
    return true;
  }
  if (cleared === 'non-empty') {
    clearBlocked = true;
    clearMarkerChecked = true;
    return true;
  }
  if (!(await clearClearFence(kv, FENCE_STORE, () => startClearEpoch !== clearEpoch))) {
    return true;
  }
  if (startClearEpoch !== clearEpoch) {
    return true;
  }
  clearMarkerChecked = true;
  return false;
}

async function trackClearFenceReconciliation(entry: ClearFenceReconciliation): Promise<boolean> {
  try {
    return await entry.promise;
  } finally {
    if (clearFenceReconciliation === entry) {
      clearFenceReconciliation = null;
    }
  }
}

function isClearBlocked(startClearEpoch: number, kv: RecentPrsKv | null): Promise<boolean> {
  if (startClearEpoch !== clearEpoch || clearBlocked) {
    return Promise.resolve(true);
  }
  if (clearMarkerChecked) {
    return Promise.resolve(false);
  }
  const inFlight = clearFenceReconciliation;
  if (inFlight?.epoch === clearEpoch) {
    return inFlight.promise;
  }
  const entry: ClearFenceReconciliation = {
    epoch: clearEpoch,
    promise: reconcileClearFence(startClearEpoch, kv),
  };
  clearFenceReconciliation = entry;
  return trackClearFenceReconciliation(entry);
}

// Runs inside the per-key chain slot (a write's own slot or the read's
// migration slot), so the legacy blob migrates at most once and never
// overwrites newer KV state.
async function migrateLegacy(
  kv: RecentPrsKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (legacyMigrationDone || fenced(startClearEpoch)) {
    return 'ok';
  }
  const read = await readStoredValueForUpdate(PR_REVIEW_RECENTS_KEY);
  if (read.status === 'unreadable') {
    return 'unreadable';
  }
  if (fenced(startClearEpoch)) {
    return 'ok';
  }
  if (read.value === null || read.value.length === 0) {
    legacyMigrationDone = true;
    return 'ok';
  }
  const marker = await readLegacyMigrationMarker(kv, FENCE_STORE);
  if (marker === 'unreadable') {
    return 'error';
  }
  if (marker === 'present') {
    legacyMigrationDone = true;
    return 'ok';
  }
  if (fenced(startClearEpoch)) {
    return 'ok';
  }
  const legacyRecents = parseRecents(read.value).slice(0, RECENT_PR_LIMIT);
  try {
    const existing = await kv.getItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY);
    if (fenced(startClearEpoch)) {
      return 'ok';
    }
    if (existing === null) {
      await kv.setItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY, toJsonString(legacyRecents));
    }
  } catch {
    return 'error';
  }
  if (fenced(startClearEpoch)) {
    return 'ok';
  }
  try {
    await deleteStoredValueWithRetry(PR_REVIEW_RECENTS_KEY);
  } catch {
    // The recents landed in KV; record a durable marker so a failed legacy-key
    // delete cannot replay this blob over newer state on the next launch.
    if (fenced(startClearEpoch)) {
      return 'ok';
    }
    if (!(await markLegacyMigration(kv, FENCE_STORE))) {
      return 'error';
    }
  }
  if (fenced(startClearEpoch)) {
    return 'ok';
  }
  legacyMigrationDone = true;
  return 'ok';
}

function migrateLegacyForRead(
  kv: RecentPrsKv,
  startClearEpoch: number
): Promise<LegacyMigrationStatus> {
  if (legacyMigrationDone) {
    return Promise.resolve('ok');
  }
  if (legacyMigrationPromise) {
    return legacyMigrationPromise;
  }
  const attempt = chainSave(PR_REVIEW_RECENTS_KEY, () => migrateLegacy(kv, startClearEpoch));
  legacyMigrationPromise = attempt;
  // eslint-disable-next-line eslint-plugin-promise/prefer-await-to-then -- clear the single-flight slot when this attempt settles
  void attempt.finally(() => {
    if (legacyMigrationPromise === attempt) {
      legacyMigrationPromise = null;
    }
  });
  return attempt;
}

async function readRecentsFromKv(kv: RecentPrsKv, startClearEpoch: number): Promise<RecentPrsRead> {
  if (fenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  let raw: string | null = null;
  try {
    raw = await kv.getItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY);
  } catch (error) {
    reportKvFailure('read', error);
    return { status: 'unreadable' };
  }
  if (fenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  return { status: 'ok', recents: parseRecents(raw) };
}

async function readRecents(): Promise<RecentPrsRead> {
  if (clearBlocked || clearsInFlight > 0) {
    return { status: 'unreadable' };
  }
  const startClearEpoch = clearEpoch;
  const kv = await loadKv();
  if (!kv || fenced(startClearEpoch)) {
    return { status: 'unreadable' };
  }
  if ((await isClearBlocked(startClearEpoch, kv)) || fenced(startClearEpoch)) {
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
  if (fenced(startClearEpoch)) {
    return false;
  }
  try {
    await kv.setItem(PR_REVIEW_RECENTS_KEY, RECENTS_ENTRY_KEY, toJsonString(recents));
  } catch (error) {
    reportKvFailure('write', error);
    return false;
  }
  return !fenced(startClearEpoch);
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
  if (!fenced(startClearEpoch)) {
    notifyRecentPrsChanged();
  }
}

async function mutateRecents(mutate: (recents: RecentPr[]) => RecentPr[] | null): Promise<void> {
  if (clearBlocked) {
    return;
  }
  const startClearEpoch = clearEpoch;
  await writeAccountMetadata(PR_REVIEW_RECENTS_KEY, async () => {
    if (fenced(startClearEpoch)) {
      return;
    }
    const kv = await loadKv();
    if (!kv || fenced(startClearEpoch)) {
      return;
    }
    if ((await isClearBlocked(startClearEpoch, kv)) || fenced(startClearEpoch)) {
      return;
    }
    const migration = await migrateLegacy(kv, startClearEpoch);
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

async function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, ms);
  await promise;
}

// Mirrors deleteStoredValueWithRetry's cadence: a scope clear that gives up
// after one attempt leaves durable entries behind for the next account to read.
async function clearKvScopeWithRetry(kv: RecentPrsKv): Promise<void> {
  for (const retryDelayMs of KV_CLEAR_RETRY_DELAYS_MS) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next backoff
      await kv.clearScope(PR_REVIEW_RECENTS_KEY);
      return;
    } catch {
      // eslint-disable-next-line no-await-in-loop -- backoff between attempts
      await delayMs(retryDelayMs);
    }
  }
  await kv.clearScope(PR_REVIEW_RECENTS_KEY);
}

export async function clearRecentPrs(): Promise<void> {
  // Fence first: a concurrent read must not return the prior account's entries
  // while deletion is in flight, and a concurrent migration must not
  // repopulate the scope.
  clearsInFlight += 1;
  clearEpoch += 1;
  clearMarkerChecked = false;
  clearFenceReconciliation = null;
  legacyMigrationDone = true;
  legacyMigrationPromise = null;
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
          await clearKvScopeWithRetry(kv);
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
        clearBlocked = true;
        clearMarkerChecked = true;
        legacyMigrationDone = true;
        const clearFencePersisted = await writeClearFence(kv, FENCE_STORE);
        let legacyMarkerPersisted = true;
        if (legacyDeleteFailed) {
          legacyMarkerPersisted = await markLegacyMigration(kv, FENCE_STORE);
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
      const fenceCleared = await clearClearFence(kv, FENCE_STORE);
      clearBlocked = false;
      clearMarkerChecked = fenceCleared;
      legacyMigrationDone = true;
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
    clearsInFlight -= 1;
  }
  notifyRecentPrsChanged();
}

/**
 * For tests: drop the process-lifetime migration and clear-fence state so a
 * test that swaps the fake stores gets a fresh read.
 */
export function resetRecentPrsCacheForTests(): void {
  clearEpoch += 1;
  clearsInFlight = 0;
  clearBlocked = false;
  clearMarkerChecked = false;
  clearFenceReconciliation = null;
  legacyMigrationDone = false;
  legacyMigrationPromise = null;
  kvModulePromise = null;
}
