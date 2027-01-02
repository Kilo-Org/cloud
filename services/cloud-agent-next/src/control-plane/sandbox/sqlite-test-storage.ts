import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type SqliteTestStorageOptions = {
  kvStore?: Map<string, unknown>;
  onExec?: (query: string, params: SQLInputValue[]) => void;
  onKvWrite?: (key: string, value: unknown) => void;
  onKvDelete?: (key: string) => void;
  rollbackKv?: boolean;
  onTransactionRollback?: () => void;
  getDefault?: (key: string) => unknown;
};

export function createSqliteStorage(
  sqlite: DatabaseSync,
  options: SqliteTestStorageOptions = {}
): DurableObjectStorage {
  const kvStore = options.kvStore ?? new Map<string, unknown>();
  const kvGet = <T>(key: string): T | undefined => {
    if (!kvStore.has(key) && options.getDefault) {
      return options.getDefault(key) as T | undefined;
    }
    return kvStore.get(key) as T | undefined;
  };
  const kvPut = (key: string, value: unknown): void => {
    options.onKvWrite?.(key, value);
    kvStore.set(key, value);
  };
  const kvDelete = (key: string): boolean => {
    options.onKvDelete?.(key);
    return kvStore.delete(key);
  };
  const listEntries = (prefix?: string): [string, unknown][] =>
    [...kvStore.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix));

  return {
    kv: {
      get: kvGet,
      put: kvPut,
      delete: kvDelete,
      list: ({ prefix }: { prefix?: string } = {}) => listEntries(prefix),
    },
    get: async <T>(key: string) => kvGet<T>(key),
    put: async (key: string, value: unknown) => {
      kvPut(key, value);
    },
    delete: async (key: string) => kvDelete(key),
    list: async (listOptions?: { prefix?: string }) => listEntries(listOptions?.prefix),
    deleteAll: async () => kvStore.clear(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        options.onExec?.(query, params);
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      const snapshot = options.rollbackKv ? new Map(kvStore) : undefined;
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        if (snapshot) {
          kvStore.clear();
          for (const [key, value] of snapshot) kvStore.set(key, value);
        }
        options.onTransactionRollback?.();
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
}
