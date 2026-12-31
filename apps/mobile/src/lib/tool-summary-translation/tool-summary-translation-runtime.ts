/* eslint-disable max-lines -- the runtime owns the full batch/hydration/retry state machine; splitting it would scatter the invariants its generation, in-flight and retry bookkeeping share. */
/**
 * Pure module state for tool-summary translation.
 *
 * Deliberately free of `react`, `react-native`, `expo-secure-store` and
 * `sonner-native`: the transcript graph (`fixed-part-row.tsx`) imports this
 * through `use-translated-tool-summary`, and the ~12 existing agent test files
 * render that graph in the node environment without mocking the native
 * modules. The gateway client is loaded lazily by dynamic import and the
 * encrypted-KV cache through `tool-summary-translation-store`, so this module
 * stays importable anywhere.
 */

import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';

import type * as toolSummaryTranslationClient from './tool-summary-translation-client';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { type CachedToolSummaryTranslation } from '@/lib/persist/tool-summary-translation-cache';

import {
  TOOL_SUMMARY_TRANSLATION_MAX_BATCH_CHARS,
  TOOL_SUMMARY_TRANSLATION_MAX_BATCH_TEXTS,
  TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH,
} from './tool-summary-translation-limits';
import { persistTranslations, readStoredTranslations } from './tool-summary-translation-store';

export { TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH } from './tool-summary-translation-limits';

/** The default translation model: matches the web `kilo-auto/small` entry. */
export const DEFAULT_TOOL_SUMMARY_TRANSLATION_MODEL = KILO_AUTO_MODEL_TIERS.small;

/**
 * How long a resolved translation may be reused before it is re-fetched: the
 * request's "couple of days". An entry past the TTL reads as a cache miss, so
 * the row re-requests it; the entry is not deleted eagerly, because the
 * cache's own cap evicts the oldest entries instead.
 */
export const TOOL_SUMMARY_TRANSLATION_TTL_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Longest a store read may hold the first flush. The store is a warm-start
 * optimization, never a source of truth, so a read that never settles — a
 * native module that hangs — must not block every translation; past this the
 * flush proceeds memory-only.
 */
export const TOOL_SUMMARY_TRANSLATION_HYDRATION_TIMEOUT_MS = 2000;

/**
 * Longest sign-out waits for the store writes it already dispatched. A healthy
 * write settles in milliseconds; past this one is treated as hung — the store
 * is a native module, and a write that never answers must not hold sign-out
 * teardown and the disk-scope clear that follows it.
 */
export const TOOL_SUMMARY_TRANSLATION_SIGN_OUT_DRAIN_TIMEOUT_MS = 1000;

export type ToolSummaryTranslationConfig = {
  enabled: boolean;
  model: { id: string; name: string };
};

type QueueItem = {
  key: string;
  /**
   * The part's persistent id (`ToolPart.id`). It survives an app restart
   * because the transcript is refetched with it. There is one entry per (part
   * id, source text) pair, so two tool calls with the same text never share an
   * entry, while the row and the detail sheet share one entry while they show
   * the same string.
   */
  itemId: string;
  text: string;
  language: string;
  model: { id: string; name: string };
  /** The configuration generation this work was queued under. */
  generation: number;
  /** The account epoch this work was queued under; a batch serves one epoch only. */
  authEpoch: number;
};

/**
 * One unresolved summary's canonical work record. The record owns the work
 * item identity, queue membership, and failure budget together, so a duplicate
 * ensure can reuse the item a running batch compares against instead of
 * storing a second copy that breaks failure counting.
 */
type PendingTranslation = {
  item: QueueItem;
  /** Consecutive failed batch outcomes charged to this unresolved work. */
  failureCount: number;
  /** Whether the item is waiting in the queue for a concurrency slot. */
  queued: boolean;
  /**
   * Whether this record counts toward the bounded retry memory. Overflow work
   * may still be queued or in flight once, but eviction drops it from the
   * retry set without removing the canonical record its batch still serves.
   */
  remembered: boolean;
};

/** One request's worth of queued work: one language and model, unique texts. */
type FlushBatch = {
  /**
   * The configuration generation the batch was taken under. A configuration
   * change or an account reset bumps it, which fences the batch before it
   * sends: the texts and the opt-in belong to the previous generation.
   */
  generation: number;
  /** The account epoch the served work was queued under. */
  authEpoch: number;
  language: string;
  modelId: string;
  /** The unique texts this request carries, in queue order. */
  texts: string[];
  /** Every queued item the request serves, including the duplicates by text. */
  items: QueueItem[];
};

/**
 * One memory-cache entry: one source string of one part, in one language and
 * model. The source text is part of the key, so a changed source and a second
 * surface resolving a different string each get their own entry instead of
 * evicting each other.
 */
type CacheEntry = {
  translation: string;
  /** The source text the translation was made from: a changed source is a miss. */
  text: string;
  /** Wall-clock expiry: an entry past it is a miss and is re-fetched. */
  expiresAt: number;
};

/** A resolved translation: the cached entry plus the key and item it belongs to. */
type ResolvedTranslation = CachedToolSummaryTranslation & { key: string; item: QueueItem };

const CACHE_CAP = 500;
/**
 * One commit's rows mount together, so a short window collects them before the
 * first request goes out. Ten rows mounted in one commit become one batch.
 */
export const BATCH_WINDOW_MS = 40;
/** One request carries at most this many distinct texts. */
const MAX_BATCH_TEXTS = TOOL_SUMMARY_TRANSLATION_MAX_BATCH_TEXTS;
/** Total source characters one request may carry; overflow texts wait for the next batch. */
const MAX_BATCH_CHARS = TOOL_SUMMARY_TRANSLATION_MAX_BATCH_CHARS;
/** At most this many requests are in flight; the rest wait in the queue. */
const MAX_IN_FLIGHT_BATCHES = 2;
/**
 * Upper bound on remembered unresolved summaries. Re-entry to an already
 * mounted transcript is a navigation no-op, so failed work is remembered here
 * for `retryUnresolvedTranslations` instead of waiting for a remount; the cap
 * keeps that memory bounded to more than any single screen shows.
 */
const MAX_RETRYABLE_ENTRIES = 200;
/**
 * Failed batches after which a summary is considered exhausted: the row stops
 * reporting `pending` and surfaces the localized failure state instead of
 * silently holding the English source for the rest of the mount. The count is
 * consecutive per continuously mounted row: it clears on a resolution, on the
 * surface releasing the summary (remount, supersede), and on a config change —
 * so any of those re-arms the full cadence.
 */
export const TOOL_SUMMARY_TRANSLATION_MAX_FAILURES = 3;

let config: ToolSummaryTranslationConfig = {
  enabled: false,
  model: DEFAULT_TOOL_SUMMARY_TRANSLATION_MODEL,
};
// Insertion order is oldest-first, so eviction is `keys().next()`.
const cache = new Map<string, CacheEntry>();
// Each running batch stores a unique token under every key it serves, so its
// `finally` can tell whether an entry is still its own. A config change clears
// the map, so a stale batch must not delete the entry its replacement stored.
const inFlight = new Map<string, symbol>();
// Every summary that was asked for and has not resolved, keyed like the cache.
// One canonical record owns the work item, queue membership, and failure count
// so a duplicate ensure reuses the item identity a batch compares against.
// A failed batch leaves its record here so `retryUnresolvedTranslations` can
// re-queue it when the session transport comes back; a resolving batch removes
// it. `ensureTranslation` drops another source text of the same part once no
// mounted surface still asks for it, so the memory holds one entry per text a
// surface renders. Insertion order is oldest-first, so eviction is
// `keys().next()`.
const pending = new Map<string, PendingTranslation>();
// The client module loads through one memoized dynamic import, like the
// store's: concurrent batches share the single in-flight load instead of each
// re-importing, and a failed load is retried by the next batch.
let clientPromise: Promise<typeof toolSummaryTranslationClient> | null = null;

/**
 * The store writes `remember` has dispatched that have not settled yet, each
 * with the time it was dispatched. A sign-out must drain them before it clears
 * the disk scope: a write that started under the signed-out account can
 * otherwise land after the clear and leave its entry behind.
 * `drainPendingPersists` bounds that wait, so a write that never settles cannot
 * hold sign-out teardown either; for the same reason a write is remembered only
 * for that bound, so a store that never answers cannot keep one tracked
 * promise — and the entry it captured — per resolved translation for the whole
 * session.
 */
const pendingPersists = new Map<Promise<void>, number>();

/**
 * Barrier shared by account-switch cleanup and cold-start ownership
 * resolution. While armed, disk hydration waits before reading or seeding the
 * shared translation cache, and newly remembered translations stay in memory
 * immediately while deferring disk writes until the last barrier token
 * releases (dropping writes if an account reset or auth-epoch bump landed
 * meanwhile).
 */
type CleanupBarrierState =
  | { kind: 'idle' }
  | { kind: 'armed'; depth: number; promise: Promise<void>; resolve: () => void };

let cleanupBarrier: CleanupBarrierState = { kind: 'idle' };
type DeferredPersist = {
  entry: CachedToolSummaryTranslation;
  accountResetEpoch: number;
  authEpoch: number;
};
const deferredPersists: DeferredPersist[] = [];

async function waitForCleanupBarrier(): Promise<void> {
  while (cleanupBarrier.kind === 'armed') {
    // eslint-disable-next-line no-await-in-loop -- a second barrier may arm before the previous release resumes this waiter
    await cleanupBarrier.promise;
  }
}

/** Tracks one fire-and-forget store write until it settles or ages out. */
function trackPersist(write: Promise<void>): void {
  const dispatchedAt = Date.now();
  for (const [tracked, trackedAt] of pendingPersists) {
    if (dispatchedAt - trackedAt >= TOOL_SUMMARY_TRANSLATION_SIGN_OUT_DRAIN_TIMEOUT_MS) {
      pendingPersists.delete(tracked);
    }
  }
  pendingPersists.set(write, dispatchedAt);
  void (async () => {
    try {
      await write;
    } catch {
      // The store already reports its own failure as a cache miss; the tracker
      // must only stop tracking the write, so a rejection neither leaks the
      // entry in `pendingPersists` nor escapes as an unhandled rejection.
    } finally {
      pendingPersists.delete(write);
    }
  })();
}

async function loadClient(): Promise<typeof toolSummaryTranslationClient> {
  const pendingClient = (clientPromise ??= import('./tool-summary-translation-client'));
  try {
    return await pendingClient;
  } catch (error) {
    if (clientPromise === pendingClient) {
      clientPromise = null;
    }
    throw error;
  }
}

let activeBatches = 0;
/**
 * The dispatch fence of every batch that is still running. A batch taken under
 * an opt-in, a model or an account that `setConfig` or the account reset
 * replaces must not send its texts, and one already on the wire is cancelled
 * instead of completing under the next account's credentials, so both reset
 * paths abort the controllers here.
 */
const batchControllers = new Set<AbortController>();

/** Aborts every running batch's request and forgets them; they clear on their own. */
function abortActiveBatches(): void {
  for (const controller of batchControllers) {
    controller.abort();
  }
  batchControllers.clear();
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let version = 0;
/**
 * Bumped whenever the opt-in or the selected model changes. Queued and active
 * work captures the generation it was created under, so `setConfig` drops
 * queued items and a resolving batch discards results that belong to a prior
 * generation: a summary queued before the user disabled translation or switched
 * models must never reach the gateway.
 */
let generation = 0;
/**
 * The disk cache is read once per module instance. Until that read settles,
 * `flush` holds every batch: dispatching first would re-request a summary the
 * store already holds, which is the offline restart case.
 */
let hydrationStarted = false;
let hydrated = false;
/**
 * Bumped by {@link clearToolSummaryTranslationMemory} on sign-out and on a
 * direct account switch. {@link startHydration} reads it before it awaits the
 * store and drops the seed when it changed meanwhile: the entries that read
 * returns belong to the account the reset just dropped, so seeding them would
 * repopulate the cache the reset cleared. Only the account reset counts here —
 * a configuration change keeps the cache and its hydration seed.
 */
let accountResetEpoch = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * The translation identity: the persistent part id plus the source string it
 * was made from, under one language and model. The part id keeps two tool calls
 * with the same text apart; the source string lets a changed source and a
 * second surface each resolve on their own entry instead of evicting the other.
 */
// eslint-disable-next-line max-params -- the language, model, part id and source text form the key
function translationKey(language: string, modelId: string, itemId: string, text: string): string {
  return `${language}\u0000${modelId}\u0000${itemId}\u0000${text}`;
}

/**
 * How many mounted surfaces currently ask for one key's source text. The hook
 * effect registers its surface while it renders the text and releases it on
 * cleanup, so a part shown by two surfaces (row and detail sheet) under
 * different source strings holds both keys, while a part whose text streamed
 * on holds only the settled one.
 */
const surfaceInterest = new Map<string, number>();

function addSurfaceInterest(key: string): void {
  surfaceInterest.set(key, (surfaceInterest.get(key) ?? 0) + 1);
}

function removeSurfaceInterest(key: string): void {
  const count = surfaceInterest.get(key) ?? 0;
  if (count <= 1) {
    surfaceInterest.delete(key);
  } else {
    surfaceInterest.set(key, count - 1);
  }
}

/** True when a key has spent its retry budget and must not be dispatched again. */
function isExhausted(key: string): boolean {
  return (pending.get(key)?.failureCount ?? 0) >= TOOL_SUMMARY_TRANSLATION_MAX_FAILURES;
}

/**
 * Deletes a record once it neither counts toward the retry memory nor has
 * queued or in-flight work to serve, so evicted work cannot retain its item
 * and source text for the rest of the session. An exhausted record is kept
 * until its surface releases the summary, the configuration changes, or
 * account memory is cleared: eviction from the bounded retry set must not
 * discard the failure state a mounted row still reports.
 */
function retireIfUnused(entry: PendingTranslation): void {
  if (
    !entry.remembered &&
    !entry.queued &&
    !inFlight.has(entry.item.key) &&
    entry.failureCount < TOOL_SUMMARY_TRANSLATION_MAX_FAILURES &&
    pending.get(entry.item.key) === entry
  ) {
    pending.delete(entry.item.key);
  }
}

/**
 * Drops the oldest remembered record from the retry set when the cap is full.
 * The canonical record stays in place if it is still queued or in flight, so
 * its one dispatch can finish without leaving an orphaned queue entry, and is
 * deleted as soon as that work settles.
 */
function evictOldestRemembered(): void {
  let rememberedCount = 0;
  let oldest: PendingTranslation | undefined = undefined;
  for (const entry of pending.values()) {
    if (entry.remembered) {
      oldest ??= entry;
      rememberedCount += 1;
    }
  }
  if (rememberedCount >= MAX_RETRYABLE_ENTRIES && oldest !== undefined) {
    oldest.remembered = false;
    retireIfUnused(oldest);
  }
}

/**
 * Drops one part's superseded source text from the retry memory and from the
 * queue. A text is superseded only when no mounted surface asks for it any
 * more: a part renders one source string at a time, but two surfaces may
 * render two strings of one part side by side, so a text another surface still
 * shows must neither be dropped from the queue nor from the retry memory. A
 * text no surface shows any more, though, must neither be dispatched from the
 * queue by a later flush nor re-sent by `retryUnresolvedTranslations`: either
 * would carry a summary the rows no longer show.
 */
// eslint-disable-next-line max-params -- the language, model, part id and source text form the key
function forgetSupersededEntries(
  language: string,
  modelId: string,
  itemId: string,
  key: string
): void {
  const partPrefix = `${language}\u0000${modelId}\u0000${itemId}\u0000`;
  for (const remembered of pending.keys()) {
    if (
      remembered !== key &&
      remembered.startsWith(partPrefix) &&
      !surfaceInterest.has(remembered)
    ) {
      pending.delete(remembered);
    }
  }
}

/** Makes room for one more entry by dropping the oldest (insertion order). */
function makeCacheRoom(): void {
  while (cache.size >= CACHE_CAP) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    cache.delete(oldest);
  }
}

/**
 * True when the cache holds a usable translation for this key and source: an
 * entry made from different text, or one past the TTL, is a miss.
 */
function isFreshCacheEntry(key: string, text: string, now: number): boolean {
  const entry = cache.get(key);
  if (entry === undefined) {
    return false;
  }
  return entry.text === text && entry.expiresAt > now;
}

const noopTimeoutResolution = (_entries: CachedToolSummaryTranslation[]) => undefined;
const noopVoidResolution = () => undefined;

/**
 * Awaits the stored read, or `[]` once {@link
 * TOOL_SUMMARY_TRANSLATION_HYDRATION_TIMEOUT_MS} elapses: a read that never
 * settles must not hold every translation, and the cache is an optimization
 * either way. The timer is cleared when the read wins; a read that settles
 * after the timeout is discarded.
 */
async function readStoredTranslationsWithinTimeout(): Promise<CachedToolSummaryTranslation[]> {
  let resolveTimeout: (entries: CachedToolSummaryTranslation[]) => void = noopTimeoutResolution;
  const timeout = new Promise<CachedToolSummaryTranslation[]>(resolve => {
    resolveTimeout = resolve;
  });
  const timeoutId = setTimeout(() => {
    resolveTimeout([]);
  }, TOOL_SUMMARY_TRANSLATION_HYDRATION_TIMEOUT_MS);
  try {
    return await Promise.race([readStoredTranslations(), timeout]);
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * One lazy read of the encrypted-KV cache, started from `setConfig` when the
 * opt-in turns on and from the first `ensureTranslation`. It seeds the memory
 * cache with the unexpired entries, then emits. A store failure or a read that
 * never settles reads as no entries (memory only), so the flush is released
 * either way and translation never waits on the cache. A read that settles
 * after an account reset seeds nothing: the reset's clear is final.
 */
function startHydration(): void {
  if (hydrationStarted) {
    return;
  }
  hydrationStarted = true;
  const epochAtStart = accountResetEpoch;
  void (async () => {
    try {
      if (cleanupBarrier.kind === 'armed') {
        await waitForCleanupBarrier();
        if (epochAtStart !== accountResetEpoch) {
          return;
        }
      }
      const entries = await readStoredTranslationsWithinTimeout();
      if (cleanupBarrier.kind === 'armed') {
        await waitForCleanupBarrier();
      }
      if (epochAtStart !== accountResetEpoch) {
        return;
      }
      const now = Date.now();
      let seeded = false;
      for (const stored of entries) {
        const expiresAt = stored.storedAt + TOOL_SUMMARY_TRANSLATION_TTL_MS;
        const key = translationKey(stored.language, stored.modelId, stored.itemId, stored.text);
        if (expiresAt > now && !cache.has(key)) {
          makeCacheRoom();
          cache.set(key, { translation: stored.translation, text: stored.text, expiresAt });
          seeded = true;
        }
      }
      if (seeded) {
        version += 1;
        emit();
      }
    } catch {
      // Intentionally empty; the docblock above states why.
    } finally {
      hydrated = true;
      flush();
    }
  })();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getVersion(): number {
  return version;
}

/**
 * How many summaries are waiting for a concurrency slot. Exposed alongside
 * `getVersion` for the runtime's tests: a row retries on its own cadence while
 * its summary is unresolved, so a waiting summary that took two entries here
 * would grow the queue with every tick of every mounted row.
 */
export function getQueueSize(): number {
  let size = 0;
  for (const entry of pending.values()) {
    if (entry.queued) {
      size += 1;
    }
  }
  return size;
}

export function getConfig(): ToolSummaryTranslationConfig {
  return config;
}

/** Shallow-equal guard: only a real change bumps the version and notifies. */
export function setConfig(next: ToolSummaryTranslationConfig): void {
  if (
    config.enabled === next.enabled &&
    config.model.id === next.model.id &&
    config.model.name === next.model.name
  ) {
    return;
  }
  config = { enabled: next.enabled, model: { id: next.model.id, name: next.model.name } };
  // Any queued work was captured under the previous opt-in/model; dropping it
  // here (and skipping the mismatched generation in `takeBatch`) stops
  // translations the user just turned off or moved to another model. In-flight
  // entries are cleared too: their result is discarded by `runBatch`, and
  // leaving them would make `ensureTranslation` dedupe a fresh request against
  // a summary that will never resolve, so the row would stay untranslated.
  // The retry memory is cleared with them: mounted rows re-request under the
  // new generation through the hook effect, so remembering the old model's
  // failures would only make `retryUnresolvedTranslations` re-send work the
  // user just invalidated.
  generation += 1;
  // Fence the batches taken under the previous opt-in/model: an aborted one
  // never sends, and one already on the wire is cancelled instead of landing
  // after the user turned translation off.
  abortActiveBatches();
  pending.clear();
  inFlight.clear();
  // The hook effect re-runs for every active row (its deps carry the config),
  // so interest re-registers under the new generation.
  surfaceInterest.clear();
  if (config.enabled) {
    // Warm the disk read as soon as the opt-in is on, in parallel with the
    // first transcript mount, so a cached summary is known before the flush.
    startHydration();
  }
  version += 1;
  emit();
}

/**
 * True when the key's shared retry budget is spent: the batches that carried
 * this summary failed {@link TOOL_SUMMARY_TRANSLATION_MAX_FAILURES} times
 * without a translation, so a mounted row may surface the localized failure
 * state instead of holding `pending` forever. Not final — a resolution, the
 * surface releasing the summary, or a config change clears the budget.
 */
// eslint-disable-next-line max-params -- the language, model, part id and source text form the key, like `getTranslation`
export function isTranslationFailed(
  itemId: string,
  text: string,
  language: string,
  modelId: string
): boolean {
  return (
    (pending.get(translationKey(language, modelId, itemId, text))?.failureCount ?? 0) >=
    TOOL_SUMMARY_TRANSLATION_MAX_FAILURES
  );
}

// eslint-disable-next-line max-params -- the part id, source text, language and model are the lookup key
export function getTranslation(
  itemId: string,
  text: string,
  language: string,
  modelId: string
): string | undefined {
  const entry = cache.get(translationKey(language, modelId, itemId, text));
  if (entry === undefined || entry.text !== text || entry.expiresAt <= Date.now()) {
    return undefined;
  }
  return entry.translation;
}

/**
 * Write each resolved translation under its own key, with one notification,
 * then persist it fire-and-forget so a restart can hydrate it.
 */
function remember(resolved: ResolvedTranslation[]): void {
  if (resolved.length === 0) {
    return;
  }
  const expiresAt = Date.now() + TOOL_SUMMARY_TRANSLATION_TTL_MS;
  for (const { key, text, translation, item } of resolved) {
    makeCacheRoom();
    cache.set(key, { translation, text, expiresAt });
    // Only the attempt the pending record still belongs to clears it: a stale
    // attempt cannot remove a replacement that is already queued for the same
    // key. The cache write above still satisfies a same-scope remount's item.
    if (pending.get(key)?.item === item) {
      pending.delete(key);
    }
  }
  version += 1;
  emit();
  if (cleanupBarrier.kind === 'armed') {
    const authEpoch = currentAuthEpoch();
    for (const entry of resolved) {
      deferredPersists.push({ entry, accountResetEpoch, authEpoch });
    }
  } else {
    trackPersist(persistTranslations(resolved));
  }
}

/**
 * Take one request's worth of work: the first eligible item decides the
 * language and model (a request carries exactly one of each), its stale and
 * already-known neighbours are dropped, and duplicate texts collapse to one
 * entry that is written back to every item that carried it.
 */
function takeBatch(): FlushBatch | null {
  // Work queued before the last configuration change (opt-in off or model
  // switch) is stale, same as a key that already resolved. An expired entry or
  // one made from different text is not "already resolved". A key another
  // request already owns is neither: it stays queued instead of being dropped.
  // A retry that arrives while the attempt it races is still pending would
  // otherwise lose its re-queued work here and never issue it, leaving the row
  // in the source language; kept in the queue, it is dispatched when that
  // attempt settles unresolved, and the freshness check drops it when the
  // attempt resolves.
  const now = Date.now();
  // A batch carries only work queued under the current configuration
  // generation and account epoch; work from an earlier epoch is dropped here.
  const epoch = currentAuthEpoch();
  const eligible: PendingTranslation[] = [];
  for (const entry of pending.values()) {
    if (entry.queued) {
      const { item } = entry;
      if (item.generation !== generation || item.authEpoch !== epoch) {
        entry.queued = false;
        retireIfUnused(entry);
      } else if (entry.failureCount >= TOOL_SUMMARY_TRANSLATION_MAX_FAILURES) {
        // A key whose failure budget is spent stays parked until its surface
        // releases it; a stale queued copy must not dispatch or linger in memory.
        entry.queued = false;
        retireIfUnused(entry);
      } else if (isFreshCacheEntry(item.key, item.text, now)) {
        pending.delete(item.key);
      } else if (inFlight.has(item.key)) {
        // A retry re-queued this row while the attempt it races is still
        // pending, so the row's re-request would be lost here. Kept queued, it
        // is dispatched when that attempt settles unresolved. The part must
        // still ask for this text: `ensureTranslation` prunes a superseded
        // source text from the pending record once no surface asks for it, so
        // an owned key the part no longer asks for is gone from the map, and one
        // that resolved while it waited is dropped here instead of being
        // dispatched by a later flush. An evicted record has left the retry
        // memory, so it must not stay queued that way either: the serving
        // attempt still holds its lease, and the record retires once it settles.
        if (!entry.remembered) {
          entry.queued = false;
        }
      } else {
        eligible.push(entry);
      }
    }
  }
  const head = eligible[0];
  if (head === undefined) {
    return null;
  }
  const { language } = head.item;
  const modelId = head.item.model.id;
  const texts: string[] = [];
  const items: QueueItem[] = [];
  const seenTexts = new Set<string>();
  let batchChars = 0;

  for (const entry of eligible) {
    const { item } = entry;
    const isForeign = item.language !== language || item.model.id !== modelId;
    const isNewText = !seenTexts.has(item.text);
    const isOverflow =
      isNewText &&
      (texts.length >= MAX_BATCH_TEXTS || batchChars + item.text.length > MAX_BATCH_CHARS);
    if (!isForeign && !isOverflow) {
      entry.queued = false;
      if (isNewText) {
        seenTexts.add(item.text);
        texts.push(item.text);
        batchChars += item.text.length;
      }
      items.push(item);
    }
  }

  if (texts.length === 0) {
    return null;
  }
  return { generation, authEpoch: epoch, language, modelId, texts, items };
}

/** Fallback contract: nothing thrown here may reach a transcript row. */
async function runBatch(batch: FlushBatch): Promise<void> {
  // The scope this batch was taken under: the configuration generation and the
  // account epoch its work was queued under. A configuration change or a newer
  // epoch aborts the controller, and the client re-checks the same conditions
  // immediately before it sends, so a batch is sent only under the scope it was
  // queued with.
  const controller = new AbortController();
  const scope: toolSummaryTranslationClient.ToolSummaryTranslationScope = {
    signal: controller.signal,
    isCurrent: () =>
      !controller.signal.aborted &&
      batch.generation === generation &&
      isCurrentAuthEpoch(batch.authEpoch),
  };
  batchControllers.add(controller);
  const token = Symbol(batch.language);
  for (const item of batch.items) {
    inFlight.set(item.key, token);
  }
  // Count the batch outcome per served key: a key the batch could not
  // translate (null entry, stale generation, or a thrown request) moves one
  // step toward exhaustion. Runs on every path — the success path and a
  // thrown or unreachable request — so a gateway outage reaches exhaustion
  // like a malformed reply does. Keys in `resolved` are skipped: `remember`
  // cleared them. Keys whose remembered entry is no longer this batch's item
  // are skipped too: the surface released the summary while the attempt was
  // in flight (row unmounted, scrolled away, or superseded), and a re-ask
  // re-inserted a fresh item object — so counting would leave a count (and a
  // full summary string) behind for the rest of the session, and would charge
  // the stale attempt to the remount's fresh budget instead of starting it at
  // zero. A continuously mounted row re-inserts the same item object, so its
  // outcome still counts.
  const countFailures = (resolvedKeys: ReadonlySet<string>): void => {
    let exhausted = false;
    const epoch = currentAuthEpoch();
    for (const item of batch.items) {
      const entry = pending.get(item.key);
      if (
        item.generation === generation &&
        item.authEpoch === epoch &&
        entry?.item === item &&
        entry.remembered &&
        !resolvedKeys.has(item.key)
      ) {
        const next = entry.failureCount + 1;
        entry.failureCount = next;
        if (next >= TOOL_SUMMARY_TRANSLATION_MAX_FAILURES) {
          exhausted = true;
        }
      }
    }
    if (exhausted) {
      version += 1;
      emit();
    }
  };
  try {
    const { requestToolSummaryTranslations } = await loadClient();
    const results = await requestToolSummaryTranslations({
      texts: batch.texts,
      targetLanguage: batch.language,
      model: batch.modelId,
      scope,
    });
    const byText = new Map<string, string | null>();
    for (const [index, text] of batch.texts.entries()) {
      byText.set(text, results[index] ?? null);
    }
    const resolved: ResolvedTranslation[] = [];
    const epoch = currentAuthEpoch();
    for (const item of batch.items) {
      // Results that resolve after the opt-in, model or account changed are
      // discarded: the summary belongs to a prior scope. A same-scope result
      // is still valid when the row unmounted or remounted while the request
      // was in flight: the key carries the source text, so the replacement
      // asks for exactly this translation, and `remember` clears the pending
      // record only if it is still this batch's item.
      if (item.generation === generation && item.authEpoch === epoch) {
        const translation = byText.get(item.text);
        if (translation !== null && translation !== undefined) {
          resolved.push({
            key: item.key,
            itemId: item.itemId,
            language: item.language,
            modelId: item.model.id,
            text: item.text,
            translation,
            storedAt: Date.now(),
            item,
          });
        }
      }
    }
    const resolvedKeys = new Set(resolved.map(entry => entry.key));
    countFailures(resolvedKeys);
    remember(resolved);
  } catch {
    // Leave it uncached; the original summary stays visible (layout is fixed).
    countFailures(new Set());
  } finally {
    activeBatches -= 1;
    batchControllers.delete(controller);
    for (const item of batch.items) {
      if (inFlight.get(item.key) === token) {
        inFlight.delete(item.key);
      }
      const entry = pending.get(item.key);
      if (entry !== undefined) {
        retireIfUnused(entry);
      }
    }
    flush();
  }
}

function flush(): void {
  if (!hydrated) {
    startHydration();
    return;
  }
  while (activeBatches < MAX_IN_FLIGHT_BATCHES) {
    const batch = takeBatch();
    if (batch === null) {
      return;
    }
    activeBatches += 1;
    void runBatch(batch);
  }
}

/** One timer per window collects every row a commit enqueued. */
function scheduleFlush(): void {
  if (flushTimer !== null) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, BATCH_WINDOW_MS);
}

/**
 * Request a translation for one summary. No-op for blank text, keys whose
 * translation is cached and unexpired, and keys already in flight or queued, so
 * N rows with the same summary make one call however often they retry. A
 * changed source resolves on its own key rather than being dropped by the
 * in-flight guard, and a summary parked behind the batch window or the in-flight
 * cap is not stacked again. The row does not send: the batch window collects the
 * commit's rows first.
 */
export function ensureTranslation(input: {
  itemId: string;
  text: string;
  language: string;
  model: { id: string; name: string };
}): void {
  const { itemId, text, language, model } = input;
  if (text.trim() === '' || text.length > TOOL_SUMMARY_TRANSLATION_MAX_TEXT_LENGTH) {
    return;
  }
  // Start the disk read now, before the batch window closes, so a hydrated
  // summary is known by the time the flush runs.
  startHydration();
  const key = translationKey(language, model.id, itemId, text);
  // This mounted surface asks for `text` until its effect cleanup runs: the
  // supersede prune below must not drop a queued copy another surface still
  // renders, and this text's own copy must outlive unrelated work.
  addSurfaceInterest(key);
  // This part now asks for `text`: any other source string remembered or
  // queued for the same part that no surface asks for any more is superseded,
  // so drop it from the retry memory and the queue before the freshness,
  // in-flight and queued guards return.
  forgetSupersededEntries(language, model.id, itemId, key);
  if (isFreshCacheEntry(key, text, Date.now())) {
    return;
  }
  // Remember the unresolved summary before the in-flight and queued guards
  // return, so `retryUnresolvedTranslations` can re-queue it after a connection
  // recovery. A mounted row's retry tick releases its interest and re-asks on
  // the same key while the attempt it waits on is still in flight; releasing
  // drops the key from this memory, and the re-ask early-returns on the guards
  // below, so only re-remembering it here keeps the row re-queueable for the
  // whole attempt. Resolution removes it (`remember`) and the map is capped, so
  // failures cannot grow without bound.
  const authEpoch = currentAuthEpoch();
  let entry = pending.get(key);
  // A stale record from an earlier generation or account epoch is replaced
  // atomically, even while an attempt under the old scope is still in flight:
  // the symbol lease in `inFlight` keeps that attempt isolated and the item
  // identity check in `runBatch` stops it from charging the replacement. The
  // replacement is queued below and waits for the old lease to settle.
  let replacesInFlight = false;
  if (
    entry !== undefined &&
    (entry.item.generation !== generation || entry.item.authEpoch !== authEpoch)
  ) {
    replacesInFlight = inFlight.has(key);
    pending.delete(key);
    entry = undefined;
  }
  // Exhausted keys stay parked until the surface releases the summary,
  // the configuration changes, or account memory is cleared: a mounted row
  // re-asking on its own retry tick must not spend more gateway requests.
  if (isExhausted(key)) {
    return;
  }
  if (entry === undefined) {
    evictOldestRemembered();
    // A re-ask under a fresh surface (row remount, config change) gets a fresh
    // failure budget because release dropped the pending record in between. A
    // duplicate ensure for work that is still remembered reuses the canonical
    // record (and its item identity) so a batch's failure outcome can still be
    // charged to it.
    entry = {
      item: {
        key,
        itemId,
        text,
        language,
        model,
        generation,
        authEpoch,
      },
      failureCount: 0,
      queued: false,
      remembered: true,
    };
    pending.set(key, entry);
  } else if (!entry.remembered) {
    // An evicted key that asks again rejoins the retry memory at the tail
    // (preserving FIFO eviction order) with a fresh failure budget, as it did
    // when the retry map and failure counts were separate structures. Its
    // canonical item stays the same so any active lease still matches it.
    evictOldestRemembered();
    pending.delete(key);
    entry.remembered = true;
    entry.failureCount = 0;
    pending.set(key, entry);
  }
  if (entry.queued || (inFlight.has(key) && !replacesInFlight)) {
    return;
  }
  entry.queued = true;
  scheduleFlush();
}

/**
 * Records that one mounted surface stopped asking for a key's source text: the
 * hook effect's cleanup calls this when its row unmounts or its source text,
 * language or model changed. Once no surface asks for a part's text any more,
 * that text leaves the retry memory and the queue immediately, so a summary a
 * row showed before it unmounted neither stays re-sendable by
 * `retryUnresolvedTranslations` on a reconnect or deep link nor is dispatched
 * by a later flush. A text another surface still renders keeps its interest
 * and stays served.
 */
export function releaseTranslationInterest(input: {
  itemId: string;
  text: string;
  language: string;
  model: { id: string; name: string };
}): void {
  if (input.text.trim() === '') {
    return;
  }
  const key = translationKey(input.language, input.model.id, input.itemId, input.text);
  removeSurfaceInterest(key);
  if (surfaceInterest.has(key)) {
    // Another mounted surface still renders this text: it is not superseded.
    return;
  }
  pending.delete(key);
}

/**
 * Re-queue every summary that was asked for but never resolved. The session
 * transport calls this when it reconnects: a batch that failed while the
 * gateway was unreachable left its records in `pending`, and re-entering an
 * already-mounted transcript is a navigation no-op, so no remount would
 * re-request them and the rows would keep showing the source language.
 * Idempotent while a request is still in flight or already waiting: `takeBatch`
 * keeps keys another batch already owns queued, so they are requested once that
 * attempt settles unresolved, and drops them if it resolves them, while a key
 * the queue already holds is not stacked a second time. The opt-in lifecycle
 * needs no check here: `setConfig` clears this memory on any change, so what
 * remains was asked for under the current configuration. A key whose failure
 * budget was spent keeps its exhausted state through this re-queue: the
 * mounted row stays in the localized failure state until a batch resolves it,
 * the surface releases the summary, or the configuration changes.
 */
export function retryUnresolvedTranslations(): void {
  if (pending.size === 0) {
    return;
  }
  for (const entry of pending.values()) {
    if (
      entry.remembered &&
      entry.failureCount < TOOL_SUMMARY_TRANSLATION_MAX_FAILURES &&
      !entry.queued
    ) {
      entry.queued = true;
    }
  }
  scheduleFlush();
}

/**
 * Drop every remembered-but-unresolved summary, the queue, the in-flight
 * bookkeeping and the in-memory cache when the authenticated account changes
 * (sign-out or a direct account switch). The retry memory and the cache
 * entries carry the previous account's tool text, and
 * `retryUnresolvedTranslations` runs from the retry mount on a deep link or a
 * connection recovery, so without this the signed-out account's summaries
 * would be sent to the gateway under the next account's token. The generation
 * bump and the aborted batches stop a batch that is still in flight under the
 * old account: one that has not sent yet never does, and one already on the
 * wire is cancelled. The emitted version drops every mounted row back to its
 * source text. The reset epoch fences a hydration read that is still in
 * flight too, so the cleared cache stays cleared.
 */
export function clearToolSummaryTranslationMemory(): void {
  generation += 1;
  abortActiveBatches();
  accountResetEpoch += 1;
  // Hydration is settled synchronously so the next account can never start a
  // disk read that seeds the previous account's on-disk tool summaries before
  // its scope clear finishes.
  hydrationStarted = true;
  hydrated = true;
  deferredPersists.length = 0;
  pending.clear();
  inFlight.clear();
  cache.clear();
  surfaceInterest.clear();
  version += 1;
  emit();
}

/**
 * Resolves once every write dispatched before the sign-out reset has settled,
 * or after {@link TOOL_SUMMARY_TRANSLATION_SIGN_OUT_DRAIN_TIMEOUT_MS}. The
 * drain is best effort, so a write that never settles is abandoned rather than
 * allowed to hold sign-out teardown; the abandoned write is also forgotten, so
 * it cannot make a later sign-out wait the bound again. The scope clear that
 * follows still runs.
 * An abandoned write that settles late cannot recreate the cleared entry: the
 * store captures the auth epoch at dispatch and removes the entry again when
 * the epoch moved, so the durable scope stays empty. The in-memory cache was
 * already dropped by the reset, so a late store write never renders either.
 */
async function drainPendingPersists(): Promise<void> {
  if (pendingPersists.size === 0) {
    return;
  }
  // Snapshot the pre-reset writes this drain covers: a newer account's write
  // dispatched while the drain runs must stay tracked if this drain times out.
  const drainedPersists = [...pendingPersists.keys()];
  let resolveTimeout: () => void = noopVoidResolution;
  const timeout = new Promise<'timeout'>(resolve => {
    resolveTimeout = () => {
      resolve('timeout');
    };
  });
  const timeoutId = setTimeout(resolveTimeout, TOOL_SUMMARY_TRANSLATION_SIGN_OUT_DRAIN_TIMEOUT_MS);
  try {
    const outcome = await Promise.race([
      // `allSettled` never rejects, so no write outcome can abort sign-out.
      Promise.allSettled(drainedPersists).then(() => 'settled' as const),
      timeout,
    ]);
    // A write the bound gave up on can hang forever, so drop the abandoned
    // writes here: the next sign-out must not see them as still pending and
    // re-pay the whole bound for work already written off.
    if (outcome === 'timeout') {
      for (const write of drainedPersists) {
        pendingPersists.delete(write);
      }
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Sign-out: reset the in-memory state and settle the store writes it already
 * dispatched, so the caller can drop the disk scope afterwards with as few
 * writes as possible left to land on it.
 *
 * The order is load-bearing. {@link clearToolSummaryTranslationMemory} bumps
 * the generation first, so a batch that resolves while the scope clear is in
 * flight is discarded by `runBatch` instead of remembered; the drain then
 * covers the writes dispatched before the bump, because a fire-and-forget
 * persist that started under the signed-out account must not reach the scope
 * after it was cleared. Resolves once no such write is outstanding, or once
 * the drain bound elapses.
 */
export async function clearToolSummaryTranslationMemoryForSignOut(): Promise<void> {
  clearToolSummaryTranslationMemory();
  await drainPendingPersists();
}

/**
 * Arms the account-switch cleanup write barrier and returns an idempotent
 * release callback for it. The barrier is reference-counted so overlapping
 * cleanups (a direct switch and a sign-out, or two rapid switches) keep it
 * armed until every cleanup has settled. Translations remembered while it is
 * armed stay in memory immediately but persist only once the last cleanup
 * releases its token, and only if no account reset or auth-epoch bump landed
 * in the meantime.
 */
export function beginToolSummaryTranslationCleanupBarrier(): () => void {
  if (cleanupBarrier.kind === 'idle') {
    let resolveBarrier: () => void = noopVoidResolution;
    const promise = new Promise<void>(resolve => {
      resolveBarrier = resolve;
    });
    cleanupBarrier = { kind: 'armed', depth: 1, promise, resolve: resolveBarrier };
  } else {
    cleanupBarrier.depth += 1;
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    if (cleanupBarrier.kind !== 'armed') {
      return;
    }
    cleanupBarrier.depth -= 1;
    if (cleanupBarrier.depth > 0) {
      return;
    }
    const { resolve } = cleanupBarrier;
    cleanupBarrier = { kind: 'idle' };
    resolve();
    const deferred = deferredPersists.splice(0);
    const resetEpoch = accountResetEpoch;
    const authEpoch = currentAuthEpoch();
    const eligible = deferred
      .filter(item => item.accountResetEpoch === resetEpoch && item.authEpoch === authEpoch)
      .map(item => item.entry);
    if (eligible.length > 0) {
      trackPersist(persistTranslations(eligible));
    }
  };
}

// Test-only: resets the module-scoped hydration, cache, and barrier state so
// cross-module lifecycle tests can drive each cold start from a clean runtime.
export function resetToolSummaryTranslationRuntimeForTests(): void {
  abortActiveBatches();
  activeBatches = 0;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (cleanupBarrier.kind === 'armed') {
    const { resolve } = cleanupBarrier;
    cleanupBarrier = { kind: 'idle' };
    resolve();
  }
  config = { enabled: false, model: DEFAULT_TOOL_SUMMARY_TRANSLATION_MODEL };
  cache.clear();
  inFlight.clear();
  pending.clear();
  pendingPersists.clear();
  deferredPersists.length = 0;
  surfaceInterest.clear();
  listeners.clear();
  version = 0;
  generation = 0;
  hydrationStarted = false;
  hydrated = false;
  accountResetEpoch = 0;
}
