import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { z } from 'zod';

/** The non-extractable signing key pair persisted at rest by both UTS session stores. */
export const cryptoKeyPairSchema = z.object({
  privateKey: z.instanceof(CryptoKey).refine(key => key.type === 'private' && !key.extractable),
  publicKey: z.instanceof(CryptoKey).refine(key => key.type === 'public'),
});

export function cachedBroadcastChannel(
  cache: Map<UtsEnvironment, BroadcastChannel>,
  environment: UtsEnvironment,
  name: string
): BroadcastChannel {
  const existing = cache.get(environment);
  if (existing !== undefined) {
    return existing;
  }
  const channel = new BroadcastChannel(name);
  cache.set(environment, channel);
  return channel;
}

export function openDatabase(name: string, objectStore: string): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(name, 1);
  request.addEventListener(
    'upgradeneeded',
    () => {
      request.result.createObjectStore(objectStore);
    },
    { once: true }
  );
  request.addEventListener(
    'success',
    () => {
      resolve(request.result);
    },
    { once: true }
  );
  request.addEventListener(
    'error',
    () => {
      reject(request.error);
    },
    { once: true }
  );
  return promise;
}

export type RecordRead<T> =
  | { readonly kind: 'missing' }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'stored'; readonly record: T };

/** Reads one record and parses it, keeping a rejected schema apart from an unreadable store. */
export async function readRecord<T>(
  database: IDBDatabase,
  objectStore: string,
  key: IDBValidKey,
  schema: z.ZodType<T>
): Promise<RecordRead<T>> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const request = database.transaction(objectStore).objectStore(objectStore).get(key);
  request.addEventListener(
    'success',
    () => {
      resolve(request.result);
    },
    { once: true }
  );
  request.addEventListener(
    'error',
    () => {
      reject(request.error);
    },
    { once: true }
  );
  const stored = await promise;
  if (stored === undefined) {
    return { kind: 'missing' };
  }
  const parsed = schema.safeParse(stored);
  if (!parsed.success) {
    return { kind: 'corrupt' };
  }
  return { kind: 'stored', record: parsed.data };
}

export interface ScannedRecord<T> {
  readonly key: IDBValidKey;
  readonly record: T;
}

/** Reads every valid record in one transaction, skipping entries its schema rejects. */
export async function scanRecords<T>(
  database: IDBDatabase,
  objectStore: string,
  schema: z.ZodType<T>
): Promise<readonly ScannedRecord<T>[]> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    keys: IDBValidKey[];
    values: unknown[];
  }>();
  const transaction = database.transaction(objectStore);
  const store = transaction.objectStore(objectStore);
  const keysRequest = store.getAllKeys();
  const valuesRequest = store.getAll();
  transaction.addEventListener(
    'complete',
    () => {
      resolve({ keys: keysRequest.result, values: valuesRequest.result });
    },
    { once: true }
  );
  transaction.addEventListener(
    'error',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const { keys, values } = await promise;
  const found: ScannedRecord<T>[] = [];
  for (const [index, key] of keys.entries()) {
    const parsed = schema.safeParse(values[index]);
    if (parsed.success) {
      found.push({ key, record: parsed.data });
    }
  }
  return found;
}

/** Runs one readwrite transaction and aborts it if the caller's signal aborts in flight. */
export async function writeRecords(
  database: IDBDatabase,
  objectStore: string,
  signal: AbortSignal | undefined,
  write: (store: IDBObjectStore) => void
): Promise<void> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const transaction = database.transaction(objectStore, 'readwrite');
  transaction.addEventListener(
    'complete',
    () => {
      resolve();
    },
    { once: true }
  );
  transaction.addEventListener(
    'abort',
    () => {
      reject(transaction.error);
    },
    { once: true }
  );
  const abort = () => {
    try {
      transaction.abort();
    } catch (error) {
      // A finished transaction has already committed or aborted.
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) {
        throw error;
      }
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    write(transaction.objectStore(objectStore));
    await promise;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
