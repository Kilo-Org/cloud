/* eslint-disable import/no-nodejs-modules -- node:sqlite is the only way to run real SQL semantics in a node test, and the expo-sqlite native module cannot load here */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
const databasePath = join(tmpdir(), `kilo-persist-entry-values-${process.pid}.db`);
let openHandle: DatabaseSync | undefined = undefined;

function currentHandle(): DatabaseSync {
  openHandle ??= new DatabaseSync(databasePath);
  return openHandle;
}

function closeHandle(): void {
  openHandle?.close();
  openHandle = undefined;
}

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
  setItemAsync: vi.fn((key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  }),
  deleteItemAsync: vi.fn((key: string) => {
    store.delete(key);
    return Promise.resolve();
  }),
}));

vi.mock('expo-crypto', () => ({
  getRandomBytesAsync: vi.fn((byteCount: number) => Promise.resolve(new Uint8Array(byteCount))),
}));

vi.mock('expo-sqlite', () => ({
  openDatabaseSync: vi.fn(() => {
    currentHandle();
    return {
      getFirstSync: (source: string): Record<string, unknown> | null => {
        if (source.includes('sqlite_master')) {
          return { 'count(*)': 0 };
        }
        if (source.startsWith('PRAGMA cipher_version')) {
          return { cipher_version: '4.5.5 community' };
        }
        if (source.startsWith('PRAGMA journal_mode')) {
          return { journal_mode: 'wal' };
        }
        return currentHandle().prepare(source).get() ?? null;
      },
      execSync: (source: string) => {
        currentHandle().exec(source);
      },
      prepareSync: (source: string) => ({
        executeSync: (params: SQLInputValue[] = []) => {
          const statement = currentHandle().prepare(source);
          if (statement.columns().length === 0) {
            const { changes, lastInsertRowid } = statement.run(...params);
            return {
              changes,
              lastInsertRowId: lastInsertRowid,
              getAllSync: () => [] as Record<string, unknown>[],
              getFirstSync: (): Record<string, unknown> | null => null,
            };
          }
          const rows = statement.all(...params);
          return {
            changes: 0,
            lastInsertRowId: 0,
            getAllSync: () => rows,
            getFirstSync: (): Record<string, unknown> | null => rows[0] ?? null,
          };
        },
        executeForRawResultSync: (params: SQLInputValue[] = []) => ({
          getAllSync: () =>
            currentHandle()
              .prepare(source)
              .all(...params)
              .map(row => Object.values(row)),
        }),
      }),
      closeAsync: () => {
        closeHandle();
        return Promise.resolve();
      },
    };
  }),
  deleteDatabaseAsync: vi.fn(() => {
    closeHandle();
    rmSync(databasePath, { force: true });
    return Promise.resolve();
  }),
}));

vi.mock('@sentry/react-native', () => ({
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
}));

/* eslint-disable import/first */
import { listEntryValues, setItem } from './encrypted-kv';

describe('listEntryValues', () => {
  afterAll(() => {
    closeHandle();
    rmSync(databasePath, { force: true });
  });

  it('pairs each key with its stored value oldest-first and rejects an empty scope', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'older', 'a');
      vi.setSystemTime(2000);
      await setItem('s', 'newer', 'b');
      await setItem('other', 'elsewhere', 'c');

      await expect(listEntryValues('s')).resolves.toEqual([
        { k: 'older', v: 'a', updatedAt: 1000 },
        { k: 'newer', v: 'b', updatedAt: 2000 },
      ]);
    } finally {
      vi.useRealTimers();
    }
    await expect(listEntryValues('')).rejects.toThrow(TypeError);
  });
});
