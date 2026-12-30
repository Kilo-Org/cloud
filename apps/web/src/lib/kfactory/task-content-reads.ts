import type { KFactoryBlobStore } from './blob-store';

export const KFACTORY_TASK_CONTENT_MAX_CONCURRENCY = 4;
export const KFACTORY_TASK_CONTENT_MAX_IN_FLIGHT = 64;
export const KFACTORY_TASK_CONTENT_IN_FLIGHT_TTL_MS = 10_000;

type InFlightContentRead = {
  promise: Promise<string>;
  storeNamespaceKey: string;
  ownerId: string;
  objectKey: string;
  expiresAt: number;
  invalidated: boolean;
};

const inFlightReads = new Map<string, InFlightContentRead>();
const databaseIdentities = new WeakMap<object, number>();
const storeIdentities = new WeakMap<object, number>();
let nextDatabaseIdentity = 0;
let nextStoreIdentity = 0;
let activeReads = 0;
const waitingForSlot: Array<() => void> = [];

function databaseIdentity(db: object): number {
  let id = databaseIdentities.get(db);
  if (id === undefined) {
    id = ++nextDatabaseIdentity;
    databaseIdentities.set(db, id);
  }
  return id;
}

function storeNamespaceKey(store: KFactoryBlobStore): string {
  const namespace = store.namespace;
  if (typeof namespace === 'string' && namespace.length > 0) return `namespace:${namespace}`;
  let id = storeIdentities.get(store);
  if (id === undefined) {
    id = ++nextStoreIdentity;
    storeIdentities.set(store, id);
  }
  return `store:${id}`;
}

async function acquireReadSlot(): Promise<void> {
  if (activeReads < KFACTORY_TASK_CONTENT_MAX_CONCURRENCY) {
    activeReads++;
    return;
  }
  await new Promise<void>(resolve => {
    waitingForSlot.push(resolve);
  });
}

function releaseReadSlot(): void {
  const next = waitingForSlot.shift();
  if (next) {
    next();
    return;
  }
  activeReads--;
}

function invalidateEntry(key: string, entry: InFlightContentRead): void {
  entry.invalidated = true;
  if (inFlightReads.get(key) === entry) inFlightReads.delete(key);
}

function settleEntry(key: string, entry: InFlightContentRead): void {
  entry.invalidated = true;
  if (inFlightReads.get(key) === entry) inFlightReads.delete(key);
}

/**
 * Drops any shared in-flight read for a removed blob so new readers fetch a
 * fresh stream while existing waiters finish against their original read.
 */
export function invalidateKFactoryTaskContentReads(options: {
  store: KFactoryBlobStore;
  ownerId?: string;
  objectKey: string;
}): void {
  const namespace = storeNamespaceKey(options.store);
  for (const [key, entry] of inFlightReads) {
    if (
      entry.storeNamespaceKey === namespace &&
      entry.objectKey === options.objectKey &&
      (options.ownerId === undefined || entry.ownerId === options.ownerId)
    ) {
      invalidateEntry(key, entry);
    }
  }
}

/** Exposed for deterministic tests of expiry and iteration bounds. */
export function clearKFactoryTaskContentReads(): void {
  for (const entry of inFlightReads.values()) entry.invalidated = true;
  inFlightReads.clear();
}

function readTaskContentShared(
  db: object,
  store: KFactoryBlobStore,
  ownerId: string,
  objectKey: string
): Promise<string> {
  const databaseId = databaseIdentity(db);
  const namespace = storeNamespaceKey(store);
  const key = JSON.stringify([databaseId, namespace, ownerId, objectKey]);
  const now = Date.now();
  const existing = inFlightReads.get(key);
  if (existing) {
    if (!existing.invalidated && existing.expiresAt > now) return existing.promise;
    invalidateEntry(key, existing);
  }

  while (inFlightReads.size >= KFACTORY_TASK_CONTENT_MAX_IN_FLIGHT) {
    const oldest = inFlightReads.entries().next().value;
    if (!oldest) break;
    invalidateEntry(oldest[0], oldest[1]);
  }

  let resolveRead!: (text: string) => void;
  let rejectRead!: (error: unknown) => void;
  const promise = new Promise<string>((resolve, reject) => {
    resolveRead = resolve;
    rejectRead = reject;
  });
  const entry: InFlightContentRead = {
    promise,
    storeNamespaceKey: namespace,
    ownerId,
    objectKey,
    expiresAt: Number.POSITIVE_INFINITY,
    invalidated: false,
  };
  inFlightReads.set(key, entry);
  void promise.then(
    () => settleEntry(key, entry),
    () => settleEntry(key, entry)
  );
  void (async () => {
    await acquireReadSlot();
    // Start the TTL when the read actually begins so queued reads are not
    // treated as expired (defeating coalescing) while waiting for a slot.
    entry.expiresAt = Date.now() + KFACTORY_TASK_CONTENT_IN_FLIGHT_TTL_MS;
    try {
      const stream = await store.get(objectKey);
      if (!stream) throw new Error('KFactory task content is unavailable');
      resolveRead(await new Response(stream).text());
    } catch (error) {
      rejectRead(error);
    } finally {
      releaseReadSlot();
    }
  })();
  return promise;
}

export async function readKFactoryTaskContentTexts(
  db: object,
  store: KFactoryBlobStore,
  ownerId: string,
  items: readonly (readonly [string, string])[]
): Promise<Map<string, string>> {
  if (items.length === 0) return new Map();
  const entries = new Array<readonly [string, string]>(items.length);
  const workerCount = Math.min(items.length, KFACTORY_TASK_CONTENT_MAX_CONCURRENCY);
  let nextIndex = 0;
  let failed = false;

  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= items.length) return;
      const item = items[index];
      if (!item) return;
      const [id, objectKey] = item;
      try {
        const text = await readTaskContentShared(db, store, ownerId, objectKey);
        entries[index] = [id, text];
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  return new Map(entries);
}
