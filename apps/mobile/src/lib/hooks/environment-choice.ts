/* eslint-disable max-lines -- storage boundary, migration, and clear recovery share one module */
import { useSyncExternalStore } from 'react';
import { z } from 'zod';

import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  deleteStoredValueWithRetry,
  readStoredValueForUpdate,
} from '@/lib/auth/secure-store-value';
import { chainSave } from '@/lib/hooks/save-chain';
import { createPrReviewStoreFence, type StoreFenceKv } from '@/lib/pr-review/pr-review-store-fence';
import { LAST_CLOUD_ENVIRONMENT_KEY } from '@/lib/storage-keys';
import { i18n } from '@/i18n';

/**
 * The last environment chosen for one repository in one scope. The web keeps
 * the same map in localStorage, so switching back to a repository restores the
 * environment picked for it instead of asking again. Entries are ordered by
 * recency: a pick moves its repository to the end of the map, and only the
 * newest {@link MAX_STORED_ENVIRONMENT_CHOICES} repositories are kept.
 */
type StoredEnvironmentChoice = Record<string, string>;

/**
 * One entry per repository a person has picked an environment in. The map is
 * otherwise never pruned by the person, so the oldest picks fall out instead of
 * growing the persisted record for every repository ever opened.
 */
export const MAX_STORED_ENVIRONMENT_CHOICES = 50;

/** The map with `key` holding `environmentId` as its most recent entry. */
export function withEnvironmentChoice(
  stored: StoredEnvironmentChoice,
  key: string,
  environmentId: string
): StoredEnvironmentChoice {
  const entries = Object.entries(stored).filter(([storedKey]) => storedKey !== key);
  entries.push([key, environmentId]);
  return Object.fromEntries(entries.slice(-MAX_STORED_ENVIRONMENT_CHOICES));
}

/** The map without `key`: a choice whose environment is gone leaves nothing behind. */
export function withoutEnvironmentChoice(
  stored: StoredEnvironmentChoice,
  key: string
): StoredEnvironmentChoice {
  return Object.fromEntries(Object.entries(stored).filter(([storedKey]) => storedKey !== key));
}

const rawStoredEnvironmentChoiceSchema = z.record(z.string(), z.unknown());
const storedEnvironmentIdSchema = z.string();
const storedChoiceRowSchema = z.object({
  environmentId: z.string(),
  order: z.number(),
});

export function parseStoredEnvironmentChoice(raw: string | null): StoredEnvironmentChoice {
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const shape = rawStoredEnvironmentChoiceSchema.safeParse(parsed);
    if (!shape.success) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(shape.data).flatMap<[string, string]>(([key, value]) => {
        const id = storedEnvironmentIdSchema.safeParse(value);
        return id.success ? [[key, id.data]] : [];
      })
    );
  } catch {
    return {};
  }
}

/**
 * The encrypted-KV scope holding one row per repository choice. The legacy
 * SecureStore key is the same string and keeps the old monolithic JSON map
 * until the migration lands it here.
 */
const ENVIRONMENT_CHOICES_SCOPE = LAST_CLOUD_ENVIRONMENT_KEY;
const ENVIRONMENT_CHOICES_LEGACY_KEY = LAST_CLOUD_ENVIRONMENT_KEY;

/** How long a failed scope clear waits before retrying. */
const KV_CLEAR_RETRY_DELAYS_MS = [250, 500, 1000] as const;

type StoredChoiceRow = {
  readonly environmentId: string;
  readonly order: number;
};

type KeyedStoredChoiceRow = {
  readonly key: string;
  readonly row: StoredChoiceRow;
};

type EnvironmentChoicesKv = StoreFenceKv & {
  getItems?: (scope: string, keys: readonly string[]) => Promise<Map<string, string>>;
  removeItem?: (scope: string, key: string) => Promise<void>;
  removeItems?: (scope: string, keys: readonly string[]) => Promise<void>;
};

const fence = createPrReviewStoreFence(ENVIRONMENT_CHOICES_SCOPE);

let kvModulePromise: Promise<EnvironmentChoicesKv | null> | null = null;
let kvInstance: EnvironmentChoicesKv | null | undefined = undefined;

function loadKv(): Promise<EnvironmentChoicesKv | null> {
  kvModulePromise ??= (async (): Promise<EnvironmentChoicesKv | null> => {
    try {
      const loaded = (await import('@/lib/persist/encrypted-kv')) as EnvironmentChoicesKv;
      kvInstance = loaded;
      return loaded;
    } catch {
      // The native SQLCipher chain cannot load in a node test environment.
      // Runtime failures never fall back to SecureStore for new choices.
      kvInstance = null;
      return null;
    }
  })();
  return kvModulePromise;
}

// Rows stay in selection-recency order (oldest first) in this map, so a save
// moves its repository to the end without sorting every other choice.
let rows = new Map<string, StoredChoiceRow>();
let nextOrder = 1;
let loadFailed = false;
let initialized = false;
let snapshot: StoredEnvironmentChoice = {};
const listeners = new Set<() => void>();

function compareRows(left: KeyedStoredChoiceRow, right: KeyedStoredChoiceRow): number {
  const byOrder = left.row.order - right.row.order;
  if (byOrder !== 0) {
    return byOrder;
  }
  if (left.key < right.key) {
    return -1;
  }
  return left.key > right.key ? 1 : 0;
}

function orderedEntries(entries: ReadonlyMap<string, StoredChoiceRow>): KeyedStoredChoiceRow[] {
  return [...entries.entries()].map(([key, row]) => ({ key, row })).sort(compareRows);
}

function buildSnapshot(entries: ReadonlyMap<string, StoredChoiceRow>): StoredEnvironmentChoice {
  return Object.fromEntries([...entries.entries()].map(([key, row]) => [key, row.environmentId]));
}

function publish(): void {
  snapshot = buildSnapshot(rows);
  for (const listener of listeners) {
    listener();
  }
}

function getSnapshot(): StoredEnvironmentChoice {
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function parseStoredRow(raw: string | null): StoredChoiceRow | null {
  if (!raw) {
    return null;
  }
  try {
    const shape = storedChoiceRowSchema.safeParse(JSON.parse(raw));
    if (!shape.success || !Number.isFinite(shape.data.order)) {
      return null;
    }
    return { environmentId: shape.data.environmentId, order: shape.data.order };
  } catch {
    return null;
  }
}

function encodeStoredRow(row: StoredChoiceRow): string {
  return JSON.stringify(row);
}

function nextOrderFor(entries: ReadonlyMap<string, StoredChoiceRow>): number {
  let max = 0;
  for (const row of entries.values()) {
    if (row.order > max) {
      max = row.order;
    }
  }
  return max + 1;
}

async function readStoredRows(kv: EnvironmentChoicesKv): Promise<Map<string, StoredChoiceRow>> {
  const entries = await kv.listEntries(ENVIRONMENT_CHOICES_SCOPE);
  const result = new Map<string, StoredChoiceRow>();
  if (entries.length === 0) {
    return result;
  }
  let values: Map<string, string> | undefined = undefined;
  if (kv.getItems !== undefined) {
    try {
      values = await kv.getItems(
        ENVIRONMENT_CHOICES_SCOPE,
        entries.map(entry => entry.k)
      );
    } catch {
      values = undefined;
    }
  }
  for (const entry of entries) {
    const mapped = values?.get(entry.k);
    // eslint-disable-next-line no-await-in-loop -- only the fallback path without batch reads awaits per key
    const raw = mapped ?? (await kv.getItem(ENVIRONMENT_CHOICES_SCOPE, entry.k));
    const row = parseStoredRow(raw);
    if (row !== null) {
      result.set(entry.k, row);
    }
  }
  return result;
}

async function removeRows(kv: EnvironmentChoicesKv, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  if (kv.removeItems !== undefined) {
    await kv.removeItems(ENVIRONMENT_CHOICES_SCOPE, keys);
    return;
  }
  if (kv.removeItem === undefined) {
    throw new Error('environment choices: removal is unavailable');
  }
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop -- fallback removes one key at a time
    await kv.removeItem(ENVIRONMENT_CHOICES_SCOPE, key);
  }
}

async function removeOverflow(
  kv: EnvironmentChoicesKv,
  entries: Map<string, StoredChoiceRow>
): Promise<Map<string, StoredChoiceRow>> {
  const ordered = orderedEntries(entries);
  if (ordered.length <= MAX_STORED_ENVIRONMENT_CHOICES) {
    return entries;
  }
  const keptCount = MAX_STORED_ENVIRONMENT_CHOICES;
  const evicted = ordered.slice(0, ordered.length - keptCount).map(entry => entry.key);
  await removeRows(kv, evicted);
  for (const key of evicted) {
    entries.delete(key);
  }
  return entries;
}

async function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(() => {
    resolve(undefined);
  }, ms);
  await promise;
}

async function clearScopeWithRetry(kv: EnvironmentChoicesKv): Promise<void> {
  for (const retryDelayMs of KV_CLEAR_RETRY_DELAYS_MS) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retry cadence: each attempt must settle before the next backoff
      await kv.clearScope(ENVIRONMENT_CHOICES_SCOPE);
      return;
    } catch {
      // eslint-disable-next-line no-await-in-loop -- backoff between attempts
      await delayMs(retryDelayMs);
    }
  }
  await kv.clearScope(ENVIRONMENT_CHOICES_SCOPE);
}

async function clearStoredChoices(kv: EnvironmentChoicesKv | null): Promise<{
  readonly kvFailed: boolean;
  readonly legacyFailed: boolean;
}> {
  let kvFailed = false;
  let legacyFailed = false;
  if (kv === null) {
    kvFailed = true;
  } else {
    try {
      await clearScopeWithRetry(kv);
    } catch {
      kvFailed = true;
    }
  }
  try {
    await deleteStoredValueWithRetry(ENVIRONMENT_CHOICES_LEGACY_KEY);
  } catch {
    legacyFailed = true;
  }
  return { kvFailed, legacyFailed };
}

async function migrateLegacy(
  kv: EnvironmentChoicesKv,
  startEpoch: number
): Promise<'ok' | 'unreadable' | 'error'> {
  if (fence.isLegacyMigrationDone() || fence.isStale(startEpoch)) {
    return 'ok';
  }
  const legacyRead = await readStoredValueForUpdate(ENVIRONMENT_CHOICES_LEGACY_KEY);
  if (legacyRead.status === 'unreadable') {
    return 'unreadable';
  }
  if (fence.isStale(startEpoch)) {
    return 'ok';
  }
  if (legacyRead.value === null || legacyRead.value.length === 0) {
    fence.markLegacyMigrationDone();
    return 'ok';
  }
  if (await fence.isClearBlocked(startEpoch, kv)) {
    return 'error';
  }
  const marker = await fence.readLegacyMigrationMarker(kv);
  if (marker === 'unreadable') {
    return 'error';
  }
  if (marker === 'present') {
    // A previous launch wrote the per-repository rows but could not delete the
    // legacy key. Never replay that stale map over newer choices.
    fence.markLegacyMigrationDone();
    return 'ok';
  }
  if (fence.isStale(startEpoch)) {
    return 'ok';
  }
  const legacyEntries = Object.entries(parseStoredEnvironmentChoice(legacyRead.value)).slice(
    -MAX_STORED_ENVIRONMENT_CHOICES
  );
  try {
    const existing = await readStoredRows(kv);
    if (fence.isStale(startEpoch)) {
      return 'ok';
    }
    const combined = new Map(existing);
    const anchors = legacyEntries.flatMap(([key], index) => {
      const row = existing.get(key);
      return row === undefined ? [] : [{ index, order: row.order }];
    });
    const existingOrders = [...existing.values()].map(row => row.order);
    const minExistingOrder = existingOrders.length > 0 ? Math.min(...existingOrders) : undefined;
    const missing = legacyEntries.flatMap(([key, environmentId], index) =>
      existing.has(key) ? [] : [{ key, environmentId, index }]
    );
    const legacyMissingOrder = (index: number): number => {
      let previous = undefined as (typeof anchors)[number] | undefined;
      for (const anchor of anchors) {
        if (anchor.index < index) {
          previous = anchor;
        } else {
          break;
        }
      }
      const next = anchors.find(anchor => anchor.index > index);
      if (previous !== undefined && next !== undefined) {
        const span = next.index - previous.index;
        return previous.order + ((next.order - previous.order) * (index - previous.index)) / span;
      }
      if (previous !== undefined) {
        const upper =
          existingOrders.filter(order => order > previous.order).sort((a, b) => a - b)[0] ??
          previous.order + (legacyEntries.length - previous.index);
        const remaining = legacyEntries.length - previous.index;
        return previous.order + ((upper - previous.order) * (index - previous.index)) / remaining;
      }
      if (next !== undefined) {
        const lower =
          existingOrders.filter(order => order < next.order).sort((a, b) => b - a)[0] ??
          next.order - (next.index + 1);
        return lower + ((next.order - lower) * (index + 1)) / (next.index + 1);
      }
      if (minExistingOrder !== undefined) {
        return minExistingOrder - legacyEntries.length + index;
      }
      return index + 1;
    };
    for (const { key, environmentId, index } of missing) {
      const order = legacyMissingOrder(index);
      // eslint-disable-next-line no-await-in-loop -- migration writes each missing repository once
      await kv.setItem(ENVIRONMENT_CHOICES_SCOPE, key, encodeStoredRow({ environmentId, order }));
      combined.set(key, { environmentId, order });
    }
    await removeOverflow(kv, combined);
  } catch {
    return 'error';
  }
  if (fence.isStale(startEpoch)) {
    return 'ok';
  }
  try {
    await deleteStoredValueWithRetry(ENVIRONMENT_CHOICES_LEGACY_KEY);
  } catch {
    if (fence.isStale(startEpoch)) {
      return 'ok';
    }
    // The rows are durable; mark the legacy map consumed so a failed delete
    // cannot replay stale choices on the next launch.
    if (!(await fence.markLegacyMigration(kv))) {
      return 'error';
    }
  }
  if (fence.isStale(startEpoch)) {
    return 'ok';
  }
  fence.markLegacyMigrationDone();
  return 'ok';
}

async function recoverPendingClear(kv: EnvironmentChoicesKv, startEpoch: number): Promise<boolean> {
  const status = await fence.readClearFence(kv);
  if (fence.isStale(startEpoch)) {
    return false;
  }
  if (status === 'unreadable') {
    return false;
  }
  if (status === 'absent') {
    return !(await fence.isClearBlocked(startEpoch, kv));
  }
  const cleared = await clearStoredChoices(kv);
  if (fence.isStale(startEpoch)) {
    return false;
  }
  if (!cleared.kvFailed && !cleared.legacyFailed) {
    await fence.recordClearSuccess(kv);
    return true;
  }
  await fence.recordClearFailure(kv, cleared.legacyFailed);
  return false;
}

// eslint-disable-next-line unicorn/prefer-top-level-await -- Metro bundles mobile modules without top-level await
const initialization = (async (): Promise<void> => {
  try {
    await chainSave(ENVIRONMENT_CHOICES_SCOPE, async () => {
      const startEpoch = fence.currentEpoch();
      const kv = await loadKv();
      if (kv === null) {
        loadFailed = true;
        publish();
        return;
      }
      if (fence.isFenced(startEpoch)) {
        publish();
        return;
      }
      if (!(await recoverPendingClear(kv, startEpoch))) {
        loadFailed = !fence.isStale(startEpoch);
        publish();
        return;
      }
      if (fence.isFenced(startEpoch)) {
        publish();
        return;
      }
      const migration = await migrateLegacy(kv, startEpoch);
      if (migration !== 'ok') {
        loadFailed = !fence.isStale(startEpoch);
        publish();
        return;
      }
      if (fence.isFenced(startEpoch)) {
        publish();
        return;
      }
      try {
        const loaded = await removeOverflow(kv, await readStoredRows(kv));
        if (fence.isFenced(startEpoch)) {
          publish();
          return;
        }
        rows = new Map(orderedEntries(loaded).map(({ key, row }) => [key, row]));
        nextOrder = nextOrderFor(rows);
        loadFailed = false;
        publish();
      } catch {
        loadFailed = !fence.isStale(startEpoch);
        publish();
      }
    });
  } catch {
    loadFailed = !fence.isBlockedNow();
    publish();
  } finally {
    initialized = true;
  }
})();

function announceSaveFailure(): void {
  announcingToast.error(i18n.t('common.couldNotSaveSetting'));
}

async function runInSaveChain(run: () => Promise<void>): Promise<void> {
  try {
    await chainSave(ENVIRONMENT_CHOICES_SCOPE, run);
  } catch {
    // Write failures are surfaced through the toast below; the chain tail must
    // not reject for later operations.
  }
}

function saveEnvironmentChoice(key: string, environmentId: string): void {
  const startEpoch = fence.currentEpoch();
  void runInSaveChain(async () => {
    if (!initialized) {
      await initialization;
    }
    if (fence.isFenced(startEpoch)) {
      return;
    }
    if (loadFailed) {
      announceSaveFailure();
      return;
    }
    const kv = kvInstance ?? (await loadKv());
    if (kv === null) {
      announceSaveFailure();
      return;
    }
    if (fence.isFenced(startEpoch)) {
      return;
    }
    const order = nextOrder;
    const hadKey = rows.has(key);
    const overflow = hadKey ? 0 : rows.size + 1 - MAX_STORED_ENVIRONMENT_CHOICES;
    const evicted = overflow > 0 ? [...rows.keys()].slice(0, overflow) : [];
    try {
      await kv.setItem(ENVIRONMENT_CHOICES_SCOPE, key, encodeStoredRow({ environmentId, order }));
      if (evicted.length > 0) {
        await removeRows(kv, evicted);
      }
    } catch {
      if (!fence.isStale(startEpoch)) {
        announceSaveFailure();
      }
      return;
    }
    if (fence.isFenced(startEpoch)) {
      return;
    }
    for (const evictedKey of evicted) {
      rows.delete(evictedKey);
    }
    rows.delete(key);
    rows.set(key, { environmentId, order });
    nextOrder = order + 1;
    publish();
  });
}

/** Drops one repository's entry, e.g. when its environment is no longer listed. */
export function forgetEnvironmentChoice(key: string): void {
  const startEpoch = fence.currentEpoch();
  void runInSaveChain(async () => {
    if (!initialized) {
      await initialization;
    }
    if (fence.isFenced(startEpoch) || loadFailed || !rows.has(key)) {
      return;
    }
    const kv = kvInstance ?? (await loadKv());
    if (kv === null) {
      announceSaveFailure();
      return;
    }
    if (fence.isFenced(startEpoch)) {
      return;
    }
    try {
      await removeRows(kv, [key]);
    } catch {
      if (!fence.isStale(startEpoch)) {
        announceSaveFailure();
      }
      return;
    }
    if (fence.isFenced(startEpoch)) {
      return;
    }
    rows.delete(key);
    publish();
  });
}

/**
 * Clears both the legacy SecureStore map and the per-repository encrypted-KV
 * rows. The in-memory snapshot clears synchronously and fences in-flight loads
 * and writes before the durable deletion settles.
 */
export function clearEnvironmentChoices(): Promise<void> {
  fence.beginClear();
  rows = new Map();
  nextOrder = 1;
  loadFailed = false;
  publish();
  return chainSave(ENVIRONMENT_CHOICES_SCOPE, async () => {
    try {
      const kv = kvInstance ?? (await loadKv());
      // Persist the fence before deleting so even a process killed mid-clear
      // leaves a durable marker that hides stale choices on the next launch.
      await fence.writeClearFence(kv);
      const cleared = await clearStoredChoices(kv);
      if (!cleared.kvFailed && !cleared.legacyFailed) {
        await fence.recordClearSuccess(kv);
        loadFailed = false;
      } else {
        await fence.recordClearFailure(kv, cleared.legacyFailed);
      }
    } catch {
      await fence.recordClearFailure(null, true);
    } finally {
      rows = new Map();
      nextOrder = 1;
      publish();
      fence.endClear();
    }
  }).catch(() => {
    // clearStoredChoices and recordClearFailure are total; keep the store usable
    // even if an unexpected failure escapes.
    fence.endClear();
  });
}

export function usePersistedEnvironmentChoice() {
  const stored = useSyncExternalStore(subscribe, getSnapshot);
  return { stored, saveEnvironmentChoice };
}

/** Drops the module-level snapshot and pending load/write fences between tests. */
export function resetEnvironmentChoicesForTests(): void {
  fence.resetStateForTests();
  kvInstance = undefined;
  kvModulePromise = null;
  rows = new Map();
  nextOrder = 1;
  loadFailed = false;
  initialized = false;
  publish();
}
