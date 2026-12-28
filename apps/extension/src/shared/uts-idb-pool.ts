import type { UtsEnvironment } from '@kilocode/uts-contracts';

/**
 * A bounded, per-environment IndexedDB connection pool. Each database name gets its own handle so
 * callers never share a connection across environments or stores; idle handles are closed once they
 * outlive the TTL, and the pool never shares them across more than `maxStores` databases.
 */
export interface IdbConnectionPoolOptions {
  readonly databaseName: (environment: UtsEnvironment) => string;
  readonly objectStore: string;
  readonly maxStores?: number;
  readonly ttlMs?: number;
}

export interface IdbConnectionPool {
  withStore<Result>(
    environment: UtsEnvironment,
    operation: (database: IDBDatabase) => Result | Promise<Result>
  ): Promise<Result>;
}

interface PoolEntry {
  readonly promise: Promise<IDBDatabase>;
  database: IDBDatabase | undefined;
  lastUsedAt: number;
}

const defaultMaxStores = 2;
const defaultTtlMs = 60_000;

function closeDatabase(database: IDBDatabase): void {
  try {
    database.close();
  } catch {
    // The handle is already unusable.
  }
}

function isInvalidStateError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'InvalidStateError';
}

export function createIdbConnectionPool(options: IdbConnectionPoolOptions): IdbConnectionPool {
  const { databaseName, objectStore } = options;
  const maxStores = options.maxStores ?? defaultMaxStores;
  const ttlMs = options.ttlMs ?? defaultTtlMs;
  const stores = new Map<UtsEnvironment, PoolEntry>();

  const evict = (environment: UtsEnvironment, entry: PoolEntry): void => {
    if (stores.get(environment) === entry) {
      stores.delete(environment);
    }
  };

  const release = (environment: UtsEnvironment, entry: PoolEntry): void => {
    evict(environment, entry);
    if (entry.database !== undefined) {
      closeDatabase(entry.database);
      return;
    }
    void (async () => {
      try {
        closeDatabase(await entry.promise);
      } catch {
        // Opening failed, so there is no connection to close.
      }
    })();
  };

  const open = (environment: UtsEnvironment): PoolEntry => {
    const existing = stores.get(environment);
    if (existing !== undefined) {
      if (Date.now() - existing.lastUsedAt < ttlMs) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
      release(environment, existing);
    }
    while (stores.size >= maxStores) {
      let oldest: [UtsEnvironment, PoolEntry] | undefined = undefined;
      for (const candidate of stores) {
        if (oldest === undefined || candidate[1].lastUsedAt < oldest[1].lastUsedAt) {
          oldest = candidate;
        }
      }
      if (oldest === undefined) {
        break;
      }
      release(oldest[0], oldest[1]);
    }
    const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
    const entry: PoolEntry = { database: undefined, lastUsedAt: Date.now(), promise };
    stores.set(environment, entry);
    const forget = () => {
      evict(environment, entry);
    };
    let request: IDBOpenDBRequest | undefined = undefined;
    try {
      request = indexedDB.open(databaseName(environment), 1);
    } catch (error) {
      forget();
      reject(error);
      return entry;
    }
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
        const database = request.result;
        entry.database = database;
        database.addEventListener(
          'versionchange',
          () => {
            forget();
            closeDatabase(database);
          },
          { once: true }
        );
        database.addEventListener(
          'close',
          () => {
            forget();
          },
          { once: true }
        );
        if (stores.get(environment) !== entry) {
          closeDatabase(database);
        }
        resolve(database);
      },
      { once: true }
    );
    request.addEventListener(
      'error',
      () => {
        forget();
        reject(request.error);
      },
      { once: true }
    );
    return entry;
  };

  const execute = async <Result>(
    entry: PoolEntry,
    operation: (database: IDBDatabase) => Result | Promise<Result>
  ): Promise<Result> => {
    const database = await entry.promise;
    try {
      return await operation(database);
    } finally {
      entry.lastUsedAt = Date.now();
    }
  };

  const withStore = async <Result>(
    environment: UtsEnvironment,
    operation: (database: IDBDatabase) => Result | Promise<Result>
  ): Promise<Result> => {
    const entry = open(environment);
    try {
      return await execute(entry, operation);
    } catch (error) {
      if (!isInvalidStateError(error)) {
        throw error;
      }
      release(environment, entry);
      const retryEntry = open(environment);
      try {
        return await execute(retryEntry, operation);
      } catch (retryError) {
        if (isInvalidStateError(retryError)) {
          release(environment, retryEntry);
        }
        throw retryError;
      }
    }
  };

  return { withStore };
}
