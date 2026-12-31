import { z } from 'zod';

/** The non-extractable signing key and its public counterpart stored with an active grant. */
export const utsKeysSchema = z.object({
  privateKey: z.instanceof(CryptoKey).refine(key => key.type === 'private' && !key.extractable),
  publicKey: z.instanceof(CryptoKey).refine(key => key.type === 'public'),
});

export function cachedChangeChannel<Key>(
  channels: Map<Key, BroadcastChannel>,
  key: Key,
  name: string
): BroadcastChannel {
  const existing = channels.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const channel = new BroadcastChannel(name);
  channels.set(key, channel);
  return channel;
}

function requestResult<Result>(request: IDBRequest<Result>): Promise<Result> {
  const { promise, resolve, reject } = Promise.withResolvers<Result>();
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

export function readStoreRecord(
  database: IDBDatabase,
  objectStore: string,
  key: IDBValidKey
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- IndexedDB hands back whatever an earlier write left; every caller parses it with its record schema.
): Promise<unknown> {
  return requestResult<unknown>(
    database.transaction(objectStore).objectStore(objectStore).get(key)
  );
}

/**
 * Selects every string primary key that starts with `prefix` using an exclusive upper bound one
 * code unit above the prefix's final delimiter.
 */
export function keyPrefixRange(prefix: string): IDBKeyRange {
  if (prefix.length === 0) {
    throw new RangeError('key prefix must not be empty');
  }
  const last = prefix.codePointAt(prefix.length - 1);
  if (last === 65_535) {
    throw new RangeError('key prefix cannot be bounded');
  }
  const upper = `${prefix.slice(0, -1)}${String.fromCodePoint((last ?? 0) + 1)}`;
  return IDBKeyRange.bound(prefix, upper, false, true);
}

export function readAllStoreRecords(
  database: IDBDatabase,
  objectStore: string,
  range?: IDBKeyRange
): Promise<{ keys: IDBValidKey[]; values: unknown[] }> {
  const { promise, resolve, reject } = Promise.withResolvers<{
    keys: IDBValidKey[];
    values: unknown[];
  }>();
  const transaction = database.transaction(objectStore);
  const store = transaction.objectStore(objectStore);
  const keysRequest = range === undefined ? store.getAllKeys() : store.getAllKeys(range);
  const valuesRequest = range === undefined ? store.getAll() : store.getAll(range);
  transaction.addEventListener(
    'complete',
    () => {
      resolve({ keys: keysRequest.result, values: valuesRequest.result });
    },
    { once: true }
  );
  transaction.addEventListener(
    'abort',
    () => {
      reject(transaction.error ?? new DOMException('Transaction aborted', 'AbortError'));
    },
    { once: true }
  );
  return promise;
}

// eslint-disable-next-line max-params -- database, store, operation and abort signal are separate boundary inputs
export async function withReadWriteStore<Result>(
  database: IDBDatabase,
  objectStore: string,
  operation: (store: IDBObjectStore) => Result,
  signal?: AbortSignal
): Promise<Result> {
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
      reject(
        transaction.error ??
          (signal?.aborted === true ? signal.reason : undefined) ??
          new DOMException('Transaction aborted', 'AbortError')
      );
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
    const result = operation(transaction.objectStore(objectStore));
    await promise;
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

// eslint-disable-next-line max-params -- database, store, key, record and abort signal are separate boundary inputs
export async function writeStoreRecord(
  database: IDBDatabase,
  objectStore: string,
  key: IDBValidKey,
  record: unknown,
  signal?: AbortSignal
): Promise<void> {
  await withReadWriteStore(
    database,
    objectStore,
    store => {
      if (record === undefined) {
        store.delete(key);
      } else {
        store.put(record, key);
      }
    },
    signal
  );
}
