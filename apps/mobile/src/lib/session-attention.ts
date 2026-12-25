/* eslint-disable max-lines -- one cohesive ack store: identity, persistence, hydration, reconcile, and the test seams read together */
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { isNeedsInputAttentionKind } from '@kilocode/notifications';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';

import { chainSave } from '@/lib/hooks/save-chain';
import { SESSION_ATTENTION_KEY } from '@/lib/storage-keys';

/**
 * Durable session-attention ack store for the mobile Agents session list
 * "needs input" indicator.
 *
 * Acks are written only when the user successfully answers, skips, or
 * responds to a permission — never on merely opening the detail screen.
 * Entries are persisted to the encrypted KV store (DEC-01) under one storage
 * scope, one row per session (`entry:<sessionId>`), and hydrated at module
 * init, so an ack survives an app restart. No secrets are persisted: entries
 * hold only session ids, raise ids, the attention status, and ack/expiry
 * timestamps.
 *
 * Raise identity is `statusUpdatedAt ?? status` (stored rows carry server
 * `status_updated_at`; remote active-only rows carry none so identity
 * degrades to the status string). Priority and action are derived, never
 * stored: `question` sorts before `permission`, and the action is the
 * existing navigation to the session detail.
 *
 * The encrypted KV is loaded lazily so the synchronous store API stays free
 * of the native SQLCipher chain (and importable in node tests). Beside the
 * entries the store publishes one hydration phase: `loading` from module init
 * until the KV read settles, `ready` once the persisted entries (or a
 * genuinely empty store) are readable, and `failed` when the KV is
 * unavailable, the read rejects, or the blob does not parse. Consumers hold
 * their needs-input affordance while the phase is `loading`: an unloaded store
 * answers "not acked" for every raise, so drawing then would show a badge for
 * a raise the person already dismissed and withdraw it a moment later. A
 * `failed` phase is settled — it is never retried and never hangs — so
 * consumers stop holding, and it answers exactly as `ready` does: an ack this
 * run recorded still hides its raise, and with no ack the badge derives from
 * the server status. Failing that way can add a badge the person dismissed,
 * but it can never suppress a genuine raise.
 *
 * No backend or tRPC imports: this is a mobile-local module so the web client
 * can keep its own copy. Its only shared imports are the pure timestamp reader,
 * because Hermes cannot parse the PostgreSQL text a stored row carries, and the
 * needs-input notification contract, so every surface classifies a status the
 * same way.
 */

/** Attention acks expire 7 days after the ack. */
export const SESSION_ATTENTION_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** Legacy item key for the single serialized entries blob written by older builds. */
const SESSION_ATTENTION_LEGACY_KEY = 'entries';

/** Per-session rows live under `entry:<sessionId>` in the storage scope. */
const SESSION_ATTENTION_ENTRY_PREFIX = 'entry:';

function sessionEntryKey(sessionId: string): string {
  return `${SESSION_ATTENTION_ENTRY_PREFIX}${sessionId}`;
}

const persistedEntrySchema = z.object({
  sessionId: z.string(),
  raiseId: z.string().nullable(),
  status: z.string().nullable(),
  ackedAt: z.number().nullable(),
  expiresAt: z.number().nullable(),
});

const persistedEntriesSchema = z.array(persistedEntrySchema);
const persistedEntryValueSchema = persistedEntrySchema.omit({ sessionId: true });

export function sessionNeedsInput(status: string | null | undefined): boolean {
  return isNeedsInputAttentionKind(status);
}

/**
 * True when two raise ids name the same raise.
 *
 * Raise identity is `statusUpdatedAt ?? status`, and the time arrives in two
 * spellings: ISO 8601 from the live rows, raw PostgreSQL text
 * (`2026-10-12 09:45:12.945+00`) from stored rows. Same instant, different
 * string, so a comparison that only used string equality would clear an ack
 * the moment the other surface reconciled the same raise. `parseTimestamp` is
 * the app's reader for both spellings: Hermes' `Date` cannot parse the
 * PostgreSQL form on its own.
 */
export function sameRaise(a: string | null, b: string | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  const at = parseTimestamp(a).getTime();
  const bt = parseTimestamp(b).getTime();
  return !Number.isNaN(at) && !Number.isNaN(bt) && at === bt;
}

/**
 * What an ack names: the raise the person answered, or only the kind of raise
 * it was.
 */
type AckIdentity =
  | { readonly kind: 'raise'; readonly raiseId: string }
  | { readonly kind: 'status'; readonly status: string };

/**
 * True when a raise id dates at or before `ackedAt`. A raise id that is not a
 * timestamp says nothing about order, so it answers false.
 */
function orderedAtOrBefore(raiseId: string | null, ackedAt: number): boolean {
  if (raiseId === null) {
    return false;
  }
  const at = parseTimestamp(raiseId).getTime();
  return !Number.isNaN(at) && at <= ackedAt;
}

/** True when a raise id is not a timestamp, which is what "the status alone" is written as. */
function isUndatedRaise(raiseId: string | null): boolean {
  return raiseId === null || Number.isNaN(parseTimestamp(raiseId).getTime());
}

/**
 * One durable entry: the answer a person gave, or the raise a re-raise cleared.
 *
 * `answered` names what the answer was about. A `raise` identity suppresses
 * that raise only; a `status` identity names the kind of raise the person
 * answered when the surface that answered carried no row time.
 * `expiresAt === null` only appears in a blob written before acks expired, and
 * those are kept.
 */
type AttentionEntry =
  | {
      readonly kind: 'acked';
      readonly answered: AckIdentity;
      readonly status: string | null;
      readonly ackedAt: number;
      readonly expiresAt: number | null;
    }
  | { readonly kind: 'cleared'; readonly raiseId: string | null; readonly status: string | null };

/** The flat shape the blob stores, and the shape the old type had. */
type PersistedAttentionEntry = {
  sessionId: string;
  raiseId: string | null;
  status: string | null;
  ackedAt: number | null;
  expiresAt: number | null;
};

/**
 * The one hydration phase the store publishes beside its entries.
 *
 * `loading` — module init until the KV read settles.
 * `ready` — the read completed: persisted entries applied, or genuinely empty.
 * `failed` — the KV is unavailable, the read rejected, or the blob does not
 * parse. Settled: never retried, so consumers must not wait on it; they fail
 * open instead.
 */
export type SessionAttentionHydration = 'loading' | 'ready' | 'failed';

type AttentionStore = {
  listeners: Set<() => void>;
  entries: Map<string, AttentionEntry>;
  revision: number;
  hydration: SessionAttentionHydration;
};

const STORE_KEY = '__kiloSessionAttentionStore__';
const globalScope = globalThis as typeof globalThis & { [STORE_KEY]?: AttentionStore };
const store: AttentionStore = (globalScope[STORE_KEY] ??= {
  listeners: new Set<() => void>(),
  entries: new Map<string, AttentionEntry>(),
  revision: 0,
  hydration: 'loading',
});

// ── Encrypted KV (lazy) ─────────────────────────────────────────────────────

/** The encrypted-KV calls this module uses, kept structural so the lazy
 * import never pulls the native SQLCipher chain into this module's types.
 * `listEntryValues` is optional so the module type stays assignable while the
 * call site still fails through the surrounding try/catch when it is absent. */
type AttentionKv = {
  listEntryValues?: (
    scope: string
  ) => Promise<readonly { readonly k: string; readonly v: string }[]>;
  setItems: (
    scope: string,
    items: readonly { readonly k: string; readonly value: string }[]
  ) => Promise<void>;
  removeItems: (scope: string, keys: readonly string[]) => Promise<void>;
  clearScope: (scope: string) => Promise<void>;
};

let kvModulePromise: Promise<AttentionKv | null> | null = null;

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize the lazy import synchronously before any await; the awaits live inside the memoized import chain (same pattern as openDatabase in encrypted-kv.ts)
async function loadKv(): Promise<AttentionKv | null> {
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

/**
 * The flat entry the blob stores: the shape a reader of an older build wrote
 * and the one this build reads back.
 */
function projectedEntry(entry: AttentionEntry): Omit<PersistedAttentionEntry, 'sessionId'> {
  if (entry.kind === 'cleared') {
    return { raiseId: entry.raiseId, status: entry.status, ackedAt: null, expiresAt: null };
  }
  return {
    raiseId: entry.answered.kind === 'raise' ? entry.answered.raiseId : entry.answered.status,
    status: entry.status,
    ackedAt: entry.ackedAt,
    expiresAt: entry.expiresAt,
  };
}

type WriteOutcome = 'written' | 'skipped' | 'failed';

type PendingChanges = {
  readonly items: { readonly k: string; readonly value: string }[];
  readonly removeKeys: string[];
};

function buildChanges(dirty: ReadonlySet<string>, removeLegacy: boolean): PendingChanges {
  const items: { readonly k: string; readonly value: string }[] = [];
  const removeKeys: string[] = [];
  for (const sessionId of dirty) {
    const entry = store.entries.get(sessionId);
    if (entry === undefined) {
      removeKeys.push(sessionEntryKey(sessionId));
    } else {
      items.push({ k: sessionEntryKey(sessionId), value: JSON.stringify(projectedEntry(entry)) });
    }
  }
  if (removeLegacy) {
    removeKeys.push(SESSION_ATTENTION_LEGACY_KEY);
  }
  return { items, removeKeys };
}

async function writeChangesSafely(changes: PendingChanges): Promise<WriteOutcome> {
  if (changes.items.length === 0 && changes.removeKeys.length === 0) {
    return 'written';
  }
  const kv = await loadKv();
  if (!kv) {
    return 'skipped';
  }
  try {
    if (changes.items.length > 0) {
      await kv.setItems(SESSION_ATTENTION_KEY, changes.items);
    }
    if (changes.removeKeys.length > 0) {
      await kv.removeItems(SESSION_ATTENTION_KEY, changes.removeKeys);
    }
    return 'written';
  } catch {
    // Swallow: a failed write keeps the in-memory store authoritative; the
    // caller requeues the dirty keys and retries once when no follow-up exists.
    return 'failed';
  }
}

// Writes are chained through `chainSave` so the last bump's state lands last;
// each write is fire-and-forget and never rejects.
let lastWrite: Promise<void> | null = null;

// Token for the queued write that has not begun serializing yet. Mutations
// arriving before that task takes its snapshot fold into the same flush instead
// of queueing another write. Sign-out clears the token so a write queued before
// it cannot land after the clear.
let pendingPersist: object | null = null;

// Session ids changed since the last write snapshot. Only these rows are
// serialized or removed on the next flush, so mutating one session never
// rewrites every tracked session. Hydration adds rows it wants cleaned up
// (expired or unbound per-session rows, migrated legacy entries) so the first
// flush removes or migrates them without waiting for an unrelated mutation.
const dirtySessions = new Set<string>();

// Set when hydration read a legacy single-blob row that still needs its
// surviving entries migrated to per-session rows and the blob removed.
let legacyCleanupPending = false;

// Bumped by sign-out and test reset so a failed write cannot requeue keys
// across a clear that owns the scope.
let writeGeneration = 0;

function markSessionDirty(sessionId: string): void {
  dirtySessions.add(sessionId);
}

function requeueFailedChanges(dirty: ReadonlySet<string>, removeLegacy: boolean): void {
  for (const sessionId of dirty) {
    dirtySessions.add(sessionId);
  }
  if (removeLegacy) {
    legacyCleanupPending = true;
  }
}

// Read through a function: the write task awaits between clearing the token
// and checking for a follow-up, so the check must see mutations that queued
// during that await rather than a narrowed value from before it.
function hasPendingPersist(): boolean {
  return pendingPersist !== null;
}

function persistEntries(): void {
  if (hasPendingPersist()) {
    return;
  }
  const token = {};
  pendingPersist = token;
  lastWrite = chainSave(SESSION_ATTENTION_KEY, async () => {
    // Serialize only after hydration settles. A write that lands during the
    // hydration window must not overwrite the persisted rows before the
    // hydrated entries are applied, or it erases other sessions' acks.
    await hydrationPromise;
    if (pendingPersist !== token) {
      return;
    }
    // Claiming the token before serializing lets a mutation that arrives while
    // the async write is in flight schedule a follow-up write.
    pendingPersist = null;
    const generation = writeGeneration;
    const dirtySnapshot = new Set(dirtySessions);
    dirtySessions.clear();
    const removeLegacy = legacyCleanupPending;
    legacyCleanupPending = false;
    const changes = buildChanges(dirtySnapshot, removeLegacy);
    const outcome = await writeChangesSafely(changes);
    if (outcome !== 'failed' || writeGeneration !== generation) {
      return;
    }
    // A coalesced write covers every mutation committed before it took its
    // snapshot, so losing it loses all of them. Requeue the dirty keys and
    // retry once immediately when no newer mutation has already queued a
    // follow-up write; otherwise the follow-up covers them. A later commit
    // retries again.
    requeueFailedChanges(dirtySnapshot, removeLegacy);
    if (hasPendingPersist()) {
      return;
    }
    const retryDirty = new Set(dirtySessions);
    dirtySessions.clear();
    const retryRemoveLegacy = legacyCleanupPending;
    legacyCleanupPending = false;
    const retryOutcome = await writeChangesSafely(buildChanges(retryDirty, retryRemoveLegacy));
    if (retryOutcome === 'failed' && writeGeneration === generation) {
      requeueFailedChanges(retryDirty, retryRemoveLegacy);
    }
  });
}

// ── Hydration ───────────────────────────────────────────────────────────────

function parseEntries(raw: string): PersistedAttentionEntry[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = persistedEntriesSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** What stored rows did to the in-memory entries. */
type HydrationApply = 'applied' | 'unchanged' | 'invalid';

function applyHydratedRows(
  rows: readonly { readonly k: string; readonly v: string }[]
): HydrationApply {
  let legacyEntries: PersistedAttentionEntry[] | null = null;
  const perSessionEntries = new Map<string, PersistedAttentionEntry>();
  for (const row of rows) {
    if (row.k === SESSION_ATTENTION_LEGACY_KEY) {
      const parsed = parseEntries(row.v);
      if (!parsed) {
        return 'invalid';
      }
      legacyEntries = parsed;
    } else if (row.k.startsWith(SESSION_ATTENTION_ENTRY_PREFIX)) {
      const value = parseEntryValue(row.v);
      if (!value) {
        return 'invalid';
      }
      const sessionId = row.k.slice(SESSION_ATTENTION_ENTRY_PREFIX.length);
      perSessionEntries.set(sessionId, { ...value, sessionId });
    }
  }
  const now = Date.now();
  let appliedCount = 0;
  const appliedLegacySessions = new Set<string>();
  const droppedSessions = new Set<string>();
  const applyEntry = (entry: PersistedAttentionEntry, fromLegacy: boolean): boolean => {
    const raiseId = entry.raiseId;
    const live = entry.expiresAt === null || entry.expiresAt > now;
    /* A mutation that landed after hydration began must win over the stale
       persisted entry: a present in-memory entry means this session already
       changed this run, so the persisted snapshot is out of date. An ack that
       names no raise (written before acks carried one) suppresses nothing. */
    const fresh = raiseId !== null && !store.entries.has(entry.sessionId);
    if (fresh && live) {
      store.entries.set(entry.sessionId, hydratedEntry(entry, raiseId));
      appliedCount += 1;
      return true;
    }
    if (!fromLegacy && !store.entries.has(entry.sessionId)) {
      // An expired or unbound per-session row is dead storage: queue it for
      // removal on hydration's cleanup flush so stale session ids do not
      // outlive their expiry in the scope.
      droppedSessions.add(entry.sessionId);
    }
    return false;
  };
  if (legacyEntries !== null) {
    legacyCleanupPending = true;
    for (const entry of legacyEntries) {
      // Per-session rows take precedence over the legacy blob.
      if (!perSessionEntries.has(entry.sessionId) && applyEntry(entry, true)) {
        appliedLegacySessions.add(entry.sessionId);
      }
    }
  }
  for (const entry of perSessionEntries.values()) {
    applyEntry(entry, false);
  }
  // Surviving legacy entries must be written as per-session rows on the first
  // flush; that flush also removes the legacy row and any per-session row
  // hydration found dead, without waiting for an unrelated mutation.
  for (const sessionId of appliedLegacySessions) {
    markSessionDirty(sessionId);
  }
  for (const sessionId of droppedSessions) {
    markSessionDirty(sessionId);
  }
  return appliedCount > 0 ? 'applied' : 'unchanged';
}

/** The one entry a stored row describes: a cleared raise, or the answer it recorded. */
function hydratedEntry(entry: PersistedAttentionEntry, raiseId: string): AttentionEntry {
  if (entry.ackedAt === null) {
    return { kind: 'cleared', raiseId, status: entry.status };
  }
  return {
    kind: 'acked',
    /* A row whose raise id is its status was answered from a surface with no
       row time: it names the kind of raise, not the raise. */
    answered:
      raiseId === entry.status ? { kind: 'status', status: raiseId } : { kind: 'raise', raiseId },
    status: entry.status,
    ackedAt: entry.ackedAt,
    expiresAt: entry.expiresAt,
  };
}

let hydrationPromise: Promise<void> | null = null;

// Dev-only: a bundle-time delay so the loading window is observable on a
// device (`EXPO_PUBLIC_*` is inlined by Metro, so the value is baked into the
// bundle and never read at runtime). Default 0 keeps the shipped timing; a
// value that is not a positive finite number is ignored.
const configuredHydrationDelayMs = __DEV__
  ? Number(process.env.EXPO_PUBLIC_SESSION_ATTENTION_HYDRATION_DELAY_MS ?? 0)
  : 0;
const devHydrationDelayMs =
  Number.isFinite(configuredHydrationDelayMs) && configuredHydrationDelayMs > 0
    ? configuredHydrationDelayMs
    : 0;

/**
 * Settle the hydration phase, bumping the revision when the phase changed — or
 * when the same settle also changed the entries, so a restored ack still
 * notifies subscribers exactly once.
 */
function settleHydration(next: SessionAttentionHydration, entriesChanged = false): void {
  const changed = store.hydration !== next;
  store.hydration = next;
  if (!changed && !entriesChanged) {
    return;
  }
  // Restored acks (and the settled phase itself) change badge decisions:
  // notify subscribers so rows re-render and re-evaluate `isAttentionAcked`.
  bumpRevision();
}

function parseEntryValue(raw: string): Omit<PersistedAttentionEntry, 'sessionId'> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = persistedEntryValueSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The one persisted read: all rows in the scope, or a failed read. */
type PersistedRead =
  | { readonly kind: 'read'; readonly rows: readonly { readonly k: string; readonly v: string }[] }
  | { readonly kind: 'error' };

function requireListEntryValues(kv: AttentionKv) {
  if (!kv.listEntryValues) {
    throw new TypeError('encrypted-kv: listEntryValues is unavailable');
  }
  return kv.listEntryValues;
}

async function readPersistedEntries(kv: AttentionKv): Promise<PersistedRead> {
  try {
    const listEntryValues = requireListEntryValues(kv);
    return {
      kind: 'read',
      rows: await listEntryValues(SESSION_ATTENTION_KEY),
    };
  } catch {
    return { kind: 'error' };
  }
}

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize hydration synchronously before any await; the awaits live inside the memoized hydration chain (same pattern as openDatabase in encrypted-kv.ts)
async function hydrate(): Promise<void> {
  if (hydrationPromise) {
    return hydrationPromise;
  }
  // Sign-out (and test reset) bump the generation. A hydration that started
  // before the bump must not apply its stale snapshot or queue a cleanup flush
  // behind the clear, or it would re-persist the signed-out account's rows.
  const generation = writeGeneration;
  hydrationPromise = (async () => {
    if (devHydrationDelayMs > 0) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      setTimeout(resolve, devHydrationDelayMs);
      await promise;
      if (writeGeneration !== generation) {
        return;
      }
    }
    const kv = await loadKv();
    if (writeGeneration !== generation) {
      return;
    }
    if (!kv) {
      // No encrypted KV on this build: settled and empty, and it never retries.
      settleHydration('failed');
      return;
    }
    const read = await readPersistedEntries(kv);
    if (writeGeneration !== generation) {
      return;
    }
    if (read.kind === 'error') {
      // Unreadable KV: settled, so consumers fail open on the server status.
      settleHydration('failed');
      return;
    }
    if (read.rows.length === 0) {
      // No rows is a genuinely empty store, not a failure.
      settleHydration('ready');
      return;
    }
    // The single hydration bump: applying rows and settling to `ready` are the
    // same transition, so applied rows still notify exactly once.
    const applied = applyHydratedRows(read.rows);
    if (applied === 'invalid') {
      settleHydration('failed');
      return;
    }
    settleHydration('ready', applied === 'applied');
    // Hydration may have found work to persist on its own: migrated legacy
    // entries, their now-obsolete legacy blob, or dead per-session rows. A
    // mutation during the hydration window already queued its own write, which
    // awaits this same hydration promise, so persistEntries folds the cleanup
    // into that write instead of queueing another.
    if (dirtySessions.size > 0 || legacyCleanupPending) {
      persistEntries();
    }
  })();
  return hydrationPromise;
}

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

let batchDepth = 0;
let batchDirty = false;

function commit(): void {
  if (batchDepth > 0) {
    batchDirty = true;
    return;
  }
  bumpRevision();
  persistEntries();
}

/**
 * Coalesce the commits of a multi-session reconciliation pass into one
 * revision bump, one subscriber sweep, and one persisted write. Nested calls
 * commit only when the outermost batch exits; a throw still commits mutations
 * already applied so subscribers and the persisted blob stay consistent.
 */
export function batchSessionAttention(run: () => void): void {
  batchDepth += 1;
  try {
    run();
  } finally {
    batchDepth -= 1;
    if (batchDepth === 0 && batchDirty) {
      batchDirty = false;
      commit();
    }
  }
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

/** The settled/unsettled hydration phase. Stable primitive, safe as a store snapshot. */
export function getHydrationSnapshot(): SessionAttentionHydration {
  return store.hydration;
}

/**
 * Server snapshot for `useSyncExternalStore`. Stable across calls so the
 * hook is SSR / RN-safe; the real revision is read on the client.
 */
function getServerSnapshot(): number {
  return 0;
}

/** Server snapshot for the hydration phase: nothing has hydrated on the server. */
function getHydrationServerSnapshot(): SessionAttentionHydration {
  return 'loading';
}

/**
 * Enders for the settle waits a caller armed, so a test reset can end them
 * instead of leaving a timer (or a latch nobody resolves) behind for the next
 * case.
 */
const settledWaitReleases = new Set<() => void>();

/**
 * Resolves once hydration has settled (`ready` or `failed`), or after
 * `deadlineMs`, whichever comes first. A background process that republishes
 * the glanceable surfaces must not be withheld indefinitely by a store that
 * has not settled, so the deadline is the caller's; the state is unchanged by
 * the wait, so a caller that times out can still read `getHydrationSnapshot()`.
 *
 * Never rejects: `hydrationPromise` settles its own read failures into
 * `failed` instead of throwing.
 */
export async function whenSessionAttentionHydrationSettled(deadlineMs: number): Promise<void> {
  if (store.hydration !== 'loading') {
    return;
  }
  const inFlight = hydrationPromise;
  const { promise: deadline, resolve: deadlineReached } = Promise.withResolvers<undefined>();
  const timer = setTimeout(deadlineReached, deadlineMs);
  function release(): void {
    clearTimeout(timer);
    deadlineReached(undefined);
  }
  settledWaitReleases.add(release);
  try {
    // No read in flight (only a test reset leaves that): the phase has not
    // settled and nothing will settle it, so only the deadline ends the wait.
    await (inFlight === null ? deadline : Promise.race([inFlight, deadline]));
  } finally {
    settledWaitReleases.delete(release);
    clearTimeout(timer);
  }
}

/**
 * Hide the needs-input badge immediately after a successful answer / skip /
 * permission response, before the server status round-trip lands.
 * `reconcileSessionAttention` clears the entry once status leaves attention.
 *
 * The ack names the raise the user answered, so it can only ever suppress that
 * raise: `statusUpdatedAt` when the answered row carried it, the status alone
 * otherwise. A caller that has no timestamp keeps the raise an existing entry
 * already tracks for the same status — the raise that was on screen when the
 * answer happened.
 *
 * A late response cannot replace a newer dated raise already tracked here.
 *
 * Re-acking the raise already acked changes nothing — skip the bump so we
 * don't fire a redundant global re-render.
 */
export function ackSessionAttention(
  sessionId: string,
  status: string,
  statusUpdatedAt?: string | null
): void {
  const entry = store.entries.get(sessionId);
  // Only a cleared entry tracks the raise still waiting for an answer; an acked
  // entry's raise was answered already and must not be reused for a new one.
  const trackedRaise = entry?.kind === 'cleared' && entry.status === status ? entry.raiseId : null;
  const raiseId = statusUpdatedAt ?? trackedRaise ?? status;
  let knownRaise: string | null = null;
  if (entry !== undefined) {
    if (entry.kind === 'cleared') {
      knownRaise = entry.raiseId;
    } else if (entry.answered.kind === 'raise') {
      knownRaise = entry.answered.raiseId;
    } else {
      knownRaise = entry.answered.status;
    }
  }
  if (
    knownRaise !== null &&
    parseTimestamp(knownRaise).getTime() > parseTimestamp(raiseId).getTime()
  ) {
    return;
  }
  if (entry?.kind === 'acked' && sameRaise(knownRaise, raiseId)) {
    return;
  }
  const now = Date.now();
  store.entries.set(sessionId, {
    kind: 'acked',
    /* A raise id equal to the status is the status alone: the answer carried no
       row time, so it names the kind of raise, not the raise. */
    answered: raiseId === status ? { kind: 'status', status } : { kind: 'raise', raiseId },
    status,
    ackedAt: now,
    expiresAt: now + SESSION_ATTENTION_EXPIRY_MS,
  });
  markSessionDirty(sessionId);
  commit();
}

/**
 * Reconcile the ack store against the latest observed status.
 *
 * `raiseId = statusUpdatedAt ?? status`.
 *
 * - expired entry: delete it and notify
 * - non-attention status: delete the entry (if any) and notify
 * - observed raise is the acked raise: no-op
 * - acked with its status alone and that same status observed: learn the raise
 *   (the ack keeps suppressing it; a later raise is then told apart)
 * - observation without a timestamp of the acked status: keep the ack — the
 *   observer cannot name the raise, and the badge it draws belongs to the
 *   raise the user answered
 * - any other raise: replace the raise and clear the ack (same-session
 *   re-raise) so the badge returns
 * - otherwise: no-op (does NOT bump the revision)
 */
export function reconcileSessionAttention(
  sessionId: string,
  status: string | null | undefined,
  statusUpdatedAt: string | null | undefined
): void {
  const entry = store.entries.get(sessionId);
  if (!entry) {
    return;
  }

  if (entry.kind === 'acked' && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
    store.entries.delete(sessionId);
    markSessionDirty(sessionId);
    commit();
    return;
  }

  if (!sessionNeedsInput(status)) {
    if (store.entries.delete(sessionId)) {
      markSessionDirty(sessionId);
      commit();
    }
    return;
  }

  const raiseId = statusUpdatedAt ?? status ?? null;

  if (entry.kind === 'cleared') {
    // Cleared ack (re-raise): keep tracking the current raise, still unacked.
    if (!sameRaise(entry.raiseId, raiseId)) {
      store.entries.set(sessionId, { kind: 'cleared', raiseId, status: status ?? null });
      markSessionDirty(sessionId);
      commit();
    }
    return;
  }

  const answeredRaise =
    entry.answered.kind === 'raise' ? entry.answered.raiseId : entry.answered.status;
  if (sameRaise(answeredRaise, raiseId)) {
    return;
  }

  if (
    entry.answered.kind === 'status' &&
    entry.answered.status === status &&
    (isUndatedRaise(raiseId) || orderedAtOrBefore(raiseId, entry.ackedAt))
  ) {
    /* Acked with the status alone: an observation that cannot be ordered after
       the answer is the raise the user answered. Learn it, so a later dated
       raise is told apart. An undateable id is the status string in production,
       so learning it can never steal a later dated raise. */
    store.entries.set(sessionId, {
      kind: 'acked',
      answered: { kind: 'raise', raiseId: raiseId ?? entry.answered.status },
      status,
      ackedAt: entry.ackedAt,
      expiresAt: entry.expiresAt,
    });
    markSessionDirty(sessionId);
    commit();
    return;
  }

  if (statusUpdatedAt == null && entry.status === status) {
    return;
  }

  store.entries.set(sessionId, { kind: 'cleared', raiseId, status: status ?? null });
  markSessionDirty(sessionId);
  commit();
}

/**
 * Sign-out cleanup: drop every ack from memory and from the encrypted KV.
 *
 * Entries carry the signed-out account's session ids, so they must not survive
 * the teardown — the next account hydrating this scope would both read the
 * previous user's ids and let a stale ack suppress its own badge. The delete
 * is chained through the same FIFO as the writes so a queued bump cannot
 * re-persist the rows afterwards, and hydration is re-armed so the next
 * signed-in account starts from an empty store.
 *
 * The hydration phase settles to `ready`, never back to `loading`: the store is
 * now authoritatively empty for the next account, and nothing re-runs hydrate
 * for this run. Returning to `loading` would hold every badge until some read
 * that never comes.
 *
 * Best effort: a storage failure is swallowed so it can never abort sign-out.
 */
export async function clearSessionAttentionForSignOut(): Promise<void> {
  const knownKeys = new Set<string>([SESSION_ATTENTION_LEGACY_KEY]);
  for (const sessionId of store.entries.keys()) {
    knownKeys.add(sessionEntryKey(sessionId));
  }
  for (const sessionId of dirtySessions) {
    knownKeys.add(sessionEntryKey(sessionId));
  }
  writeGeneration += 1;
  store.entries.clear();
  dirtySessions.clear();
  legacyCleanupPending = false;
  // One bump, through the settle helper: the phase moves to `ready` (or, when it
  // already is, the cleared entries are the change). Nothing re-runs hydrate for
  // this run, so the phase must never move back to `loading`.
  settleHydration('ready', true);
  // Invalidate any coalesced write that has not serialized yet so it cannot
  // re-persist the signed-out entries ahead of the clear.
  pendingPersist = null;
  lastWrite = chainSave(SESSION_ATTENTION_KEY, async () => {
    const kv = await loadKv();
    if (!kv) {
      return;
    }
    try {
      await kv.clearScope(SESSION_ATTENTION_KEY);
    } catch {
      // A failed scope clear must not leave the signed-out account's rows
      // readable. Enumerate the scope's current keys so rows never hydrated
      // into memory (or dropped on a failed read) are removed too, falling
      // back to the keys this run already knows if enumeration fails. Any
      // failure here is still swallowed because sign-out must not abort.
      try {
        const listEntryValues = requireListEntryValues(kv);
        const rows = await listEntryValues(SESSION_ATTENTION_KEY);
        for (const row of rows) {
          knownKeys.add(row.k);
        }
      } catch {
        // Best effort: still remove the keys this run knows about.
      }
      try {
        await kv.removeItems(SESSION_ATTENTION_KEY, [...knownKeys]);
      } catch {
        // Best effort: sign-out must never throw.
      }
    }
  });
  await lastWrite;
  // Re-arm hydration so the next account does not read the cleared rows
  // through the settled promise of this run.
  hydrationPromise = null;
}

/**
 * One raise as a reader sees it: the identity the row gives (`statusUpdatedAt ??
 * status`) plus, when the caller knows it, the row's status.
 */
export type AttentionRaise = {
  raiseId: string | null;
  status?: string | null;
};

/**
 * True when the ack names this raise.
 *
 * Raise ids are compared as identities, so a stored row's PostgreSQL text and a
 * live row's ISO form of the same instant are the same raise. A row the surface
 * cannot date (`raiseId === status`), or an ack written from a status-only
 * answer, matches by status: a miss there would draw the badge for a raise the
 * user already answered. A caller that knows the row's status time asks about
 * exactly one raise, so a re-raise under the same status shows again.
 */
export function isAttentionAcked(sessionId: string, raise: AttentionRaise): boolean {
  const entry = store.entries.get(sessionId);
  if (entry?.kind !== 'acked') {
    return false;
  }
  const answeredRaise =
    entry.answered.kind === 'raise' ? entry.answered.raiseId : entry.answered.status;
  if (sameRaise(answeredRaise, raise.raiseId)) {
    return true;
  }
  if (raise.raiseId === null || entry.status === null) {
    return false;
  }
  // A reader that cannot date its row names the status it shows: answered for
  // both variants, which is what the tray, launcher and remote rows read.
  if (raise.raiseId === entry.status) {
    return true;
  }
  // A status-only ack answers a raise of the same kind it cannot order: one
  // dated at or before the answer. A dated raise after the answer, or one of
  // another kind, is a raise the person has not answered.
  return (
    entry.answered.kind === 'status' &&
    raise.status === entry.answered.status &&
    orderedAtOrBefore(raise.raiseId, entry.ackedAt)
  );
}

/** What a needs-input surface does with its affordance for one row. */
export type NeedsInputVisibility = 'show' | 'hold' | 'hide';

/**
 * Decide one row's needs-input affordance from the server status, the store's
 * hydration phase, and whether this raise is acked.
 *
 * - `loading` — the ack store has not settled, so it answers "not acked" for
 *   every raise including one the person already dismissed: hold the
 *   affordance rather than draw a badge that would disappear a moment later.
 * - `failed` — the restored acks are unknowable, because the read failed and
 *   never retries. An ack this run recorded is a different matter: the entry
 *   map is authoritative for everything the process has learned, so a raise
 *   the person answered after the failed read stays hidden. With no ack, the
 *   badge derives from the server status alone — fail open, because a missing
 *   ack may add a badge the person dismissed but can never suppress a genuine
 *   raise.
 * - `ready` — hide only the raise the store knows was answered.
 *
 * `failed` therefore answers exactly as `ready` does; the phase stays distinct
 * because consumers must know the read settled (so they stop holding) and
 * because the failure itself is worth reporting.
 */
export function needsInputVisibility({
  status,
  hydration,
  isAcked,
}: {
  status: string | null | undefined;
  hydration: SessionAttentionHydration;
  isAcked: boolean;
}): NeedsInputVisibility {
  if (hydration === 'loading') {
    return 'hold';
  }
  if (!sessionNeedsInput(status)) {
    return 'hide';
  }
  return isAcked ? 'hide' : 'show';
}

/**
 * The visibility reader for a non-React caller that already holds the
 * hydration state (a widget, a notification planner, a background republish).
 * A component reads `needsInputVisibility` with `useSessionAttentionHydration`
 * so it re-renders when the phase settles.
 */
export function shouldShowNeedsInput(input: {
  status: string | null | undefined;
  hydration: SessionAttentionHydration;
  isAcked: boolean;
}): boolean {
  return needsInputVisibility(input) === 'show';
}

/**
 * Subscribe a component to the ack store's revision counter. When the
 * revision changes, the component re-renders and re-evaluates
 * `isAttentionAcked` for its session.
 */
export function useSessionAttentionRevision(): number {
  return useSyncExternalStore(subscribe, getRevisionSnapshot, getServerSnapshot);
}

/**
 * Subscribe a component to the hydration phase. Every transition bumps the
 * revision, so this re-renders when the phase settles ('loading' → `ready` /
 * `failed`); read it beside `isAttentionAcked` and pass both to
 * `needsInputVisibility`.
 */
export function useSessionAttentionHydration(): SessionAttentionHydration {
  return useSyncExternalStore(subscribe, getHydrationSnapshot, getHydrationServerSnapshot);
}

// ── Test-only helpers ───────────────────────────────────────────────────────

/**
 * Test-only: clear all acks, return the store to its pre-hydration phase, and
 * reset the revision counter so each test starts from a known state. A settle
 * wait an earlier case armed is released here, so no timer resolves into a
 * later case. Not for production use.
 */
export function __resetSessionAttentionForTests(): void {
  writeGeneration += 1;
  store.entries.clear();
  store.revision = 0;
  store.hydration = 'loading';
  hydrationPromise = null;
  lastWrite = null;
  pendingPersist = null;
  dirtySessions.clear();
  legacyCleanupPending = false;
  batchDepth = 0;
  batchDirty = false;
  for (const release of settledWaitReleases) {
    release();
  }
  settledWaitReleases.clear();
}

/** Test-only: re-run hydration (a simulated restart) and return its promise. */
export async function __hydrateSessionAttentionForTests(): Promise<void> {
  hydrationPromise = null;
  await hydrate();
}

/** Test-only: await every queued fire-and-forget KV write. */
export async function __flushSessionAttentionWritesForTests(): Promise<void> {
  if (lastWrite) {
    await lastWrite;
  }
}

/**
 * Test-only: peek at a session's ack state (the `raiseId` projection) or
 * undefined when no entry exists. Kept as a projection for compatibility
 * with existing tests; use `__peekSessionAttentionEntryForTests` for the
 * full entry.
 */
export function __peekSessionAttentionForTests(
  sessionId: string
): { raiseId: string | null } | undefined {
  const entry = store.entries.get(sessionId);
  return entry === undefined ? undefined : { raiseId: projectedEntry(entry).raiseId };
}

/**
 * Test-only: peek at the full entry for a session (or undefined), in the
 * persisted row's flat shape.
 */
export function __peekSessionAttentionEntryForTests(
  sessionId: string
): Omit<PersistedAttentionEntry, 'sessionId'> | undefined {
  const entry = store.entries.get(sessionId);
  return entry === undefined ? undefined : projectedEntry(entry);
}
