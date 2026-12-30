import { z } from 'zod';

import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import {
  gitlabInstanceOrigin,
  providerPrLegacyKey,
  type ProviderPrPlatform,
  type ProviderPrRef,
} from '@kilocode/app-shared/provider-review';

import { writeAccountMetadata } from '@/lib/auth/account-metadata-write';
import {
  deleteStoredValueWithRetry,
  readStoredValueForUpdate,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

export type RecentPr = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  lastOpenedAt: number;
  /**
   * Outcome of the most recent load attempt. `'failed'` marks an entry
   * whose last open did not produce an authorized payload; `'ok'` (or a
   * missing field on a legacy stored entry) marks a successful load.
   */
  lastResult?: 'ok' | 'failed';
  /**
   * The provider this entry belongs to. Entries stored before the
   * multi-provider recents (s7) carry no platform and read as `'github'` —
   * they were only ever written by the GitHub backfill.
   */
  platform?: ProviderPrPlatform;
  /**
   * GitLab only: the origin of the instance the entry was opened on.
   * Identity/recents only — the server re-derives the authoritative
   * instance (s2), so a stale hint never redirects, it only keeps one row
   * per instance.
   */
  instanceHint?: string;
};

const recentPrSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  lastOpenedAt: z.number(),
  lastResult: z.enum(['ok', 'failed']).optional(),
  platform: z.enum(CODE_REVIEW_PLATFORMS).optional(),
  instanceHint: z.string().optional(),
});

const RECENT_PR_LIMIT = 10;
const RECENTS_ENTRY_KEY = 'entries';
const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;
// A separate scope survives `clearScope(PR_REVIEW_RECENTS_KEY)`, so a failed
// legacy-key delete after migration or clear cannot replay prior-account data.
const LEGACY_MIGRATION_SCOPE = `${PR_REVIEW_RECENTS_KEY}:legacy-migration`;
const LEGACY_MIGRATION_MARKER_KEY = 'migrated';

/** The encrypted-KV calls this module uses, kept structural so the lazy import
 * never pulls the native SQLCipher chain into this module's types. */
type RecentPrsKv = {
  getItem: (scope: string, k: string) => Promise<string | null>;
  setItem: (scope: string, k: string, v: string) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
};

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

/** The identity one recents entry is stored, keyed, removed and marked under. */
export type RecentPrRef = {
  owner: string;
  repo: string;
  number: number;
  platform?: ProviderPrPlatform;
  instanceHint?: string;
};

/**
 * The collision-free recents key: platform, the GitLab instance origin, and
 * the lowercased repository path plus number. GitHub paths keep their existing
 * case-fold so a differently cased paste of the same PR still dedupes.
 */
export function recentPrKey(item: RecentPrRef): string {
  const platform = item.platform ?? 'github';
  const instance = platform === 'gitlab' ? gitlabInstanceOrigin(item.instanceHint) : '';
  return `${platform}|${instance}|${providerPrLegacyKey(item)}`;
}

/**
 * The provider ref a recents row navigates with. The entry's writers store the
 * `owner`/`repo`/`number` triple exactly as `providerPrTriple` splits the
 * provider path at its last separator, so folding it back with the platform
 * (legacy entries: GitHub) restores the ref losslessly.
 */
export function providerRefFromRecentPr(entry: RecentPrRef): ProviderPrRef {
  const platform: ProviderPrPlatform = entry.platform ?? 'github';
  if (platform === 'gitlab') {
    return {
      platform: 'gitlab',
      projectPath: `${entry.owner}/${entry.repo}`,
      mrIid: entry.number,
      ...(entry.instanceHint ? { instanceHint: entry.instanceHint } : {}),
    };
  }
  if (platform === 'bitbucket') {
    return {
      platform: 'bitbucket',
      workspace: entry.owner,
      repoSlug: entry.repo,
      prId: entry.number,
    };
  }
  return { platform: 'github', owner: entry.owner, repo: entry.repo, number: entry.number };
}

function parseRecents(raw: string | null): RecentPr[] {
  if (raw == null || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.flatMap((entry): RecentPr[] => {
      const result = recentPrSchema.safeParse(entry);
      if (!result.success) {
        return [];
      }
      return [
        { ...result.data, lastResult: result.data.lastResult === 'failed' ? 'failed' : 'ok' },
      ];
    });
  } catch {
    return [];
  }
}

function toJsonString(recents: RecentPr[]): string {
  return JSON.stringify(recents);
}

type RecentPrsRead =
  | { readonly status: 'ok'; readonly recents: RecentPr[] }
  | { readonly status: 'unreadable' };

type LegacyMigrationStatus = 'ok' | 'unreadable' | 'error';

function reportKvFailure(operation: 'read' | 'write', error: unknown): void {
  captureTelemetry({
    error,
    level: 'warning',
    tags: { 'error.subsystem': 'recent-prs', 'error.operation': operation },
    fingerprint: [`recent-prs-${operation}-failure`],
  });
}

function fenced(startClearEpoch: number): boolean {
  return startClearEpoch !== clearEpoch || clearBlocked || clearsInFlight > 0;
}

async function readLegacyMigrationMarker(
  kv: RecentPrsKv
): Promise<'present' | 'absent' | 'unreadable'> {
  try {
    return (await kv.getItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY)) !== null
      ? 'present'
      : 'absent';
  } catch {
    return 'unreadable';
  }
}

async function markLegacyMigration(kv: RecentPrsKv): Promise<boolean> {
  try {
    await kv.setItem(LEGACY_MIGRATION_SCOPE, LEGACY_MIGRATION_MARKER_KEY, '1');
    return true;
  } catch {
    return false;
  }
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
  const marker = await readLegacyMigrationMarker(kv);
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
    if (!(await markLegacyMigration(kv))) {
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
        // Fail closed: surviving recents belong to the cleared account, and a
        // surviving legacy blob must never migrate into the cleared scope.
        clearBlocked = true;
        legacyMigrationDone = true;
        if (legacyDeleteFailed && kv && !(await markLegacyMigration(kv))) {
          captureTelemetry({
            error: new Error('recent-prs legacy migration marker could not be persisted'),
            level: 'warning',
            tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
            fingerprint: ['recent-prs-clear-marker-failure'],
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
      clearBlocked = false;
      legacyMigrationDone = true;
    });
    notifyRecentPrsChanged();
  } finally {
    clearsInFlight -= 1;
  }
}

/**
 * For tests: drop the process-lifetime migration and clear-fence state so a
 * test that swaps the fake stores gets a fresh read.
 */
export function resetRecentPrsCacheForTests(): void {
  clearEpoch += 1;
  clearsInFlight = 0;
  clearBlocked = false;
  legacyMigrationDone = false;
  legacyMigrationPromise = null;
  kvModulePromise = null;
}
