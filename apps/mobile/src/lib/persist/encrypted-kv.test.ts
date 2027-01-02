/* eslint-disable max-lines -- cohesive unit suite for the encrypted-kv open/recovery contract, key validation, and KV behavior */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake native lifecycle methods and vi.fn factories settle without await because node:sqlite calls are synchronous */
/* eslint-disable import/no-nodejs-modules -- node:sqlite is the only way to run real SQL semantics in a node test, and a file-backed database is the only way to prove a reopen keeps the file; the expo-sqlite native module cannot load here */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
/* eslint-enable import/no-nodejs-modules */
import * as Sentry from '@sentry/react-native';
import * as Crypto from 'expo-crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The native modules cannot run in a node test, so they are mocked. Drizzle's
// expo driver drives the *synchronous* expo-sqlite API (`openDatabaseSync`,
// `prepareSync`, `executeSync`), so the mock exposes that shape and backs it
// with node:sqlite: the SQL Drizzle generates (LIKE, upsert, composite primary
// key, the generated migration) runs on the real engine, while open, probe, and
// recovery behavior is driven by the test seams below.

const store = new Map<string, string>();
// Every SQL statement in the order it ran. All three seams append: `getFirstSync`
// (the cipher and journal-mode probes), `execSync` (`PRAGMA key`, busy_timeout),
// and `prepareSync` (Drizzle's queries and the migration), so this is the whole
// statement stream for one open.
const sqlLog: string[] = [];
let randomCallCount = 0;
let failNextProbe = false;
// The message the probe seam throws. `database is locked` models a lock held
// by another connection; the default models a wrong key or a corrupt file.
let nextProbeMessage = 'file is not a database';
// Fails the next schema migration the way a disk error does. `migrate` reads
// the `__drizzle_migrations` ledger before it runs the schema. That read is the
// one statement Drizzle does not wrap, so the fake rejects it once. The caller
// then gets the original error, not a wrapper.
let failNextMigration = false;
// The message the migration seam throws. A corruption message routes the open
// into the reset recovery; a lock or an engine limit keeps the file and never
// counts; anything else counts toward the bounded reset.
let nextMigrationMessage = 'migration failed: disk I/O error';
// An optional `cause` for the migration seam's error, the way the driver
// wraps a failed statement.
let failNextMigrationCause: Error | undefined = undefined;
// An optional non-Error throw from the migration seam.
let failNextMigrationNonError: unknown = undefined;
let failEveryProbe = false;
let failNextPragma = false;
let failEveryPragma = false;
// `PRAGMA journal_mode = WAL` returns the mode the connection switched to.
// The fake's `getFirstSync` answers this pragma itself, so a test can force a
// rejected switch or a non-WAL answer.
let journalMode = 'wal';
// Simulates an engine that rejects the pragma outright instead of answering
// with the mode it kept.
let failJournalMode = false;
// Simulates a native handle that will not close. A leaked handle must not be
// replaced by a second connection to the same file.
let failClose = false;
// Fails the next `deleteDatabaseAsync` the way a refused file delete does, so
// the recovery's delete branch and its marker rollback can be proven.
let failNextDelete = false;
// Keys whose `setItemAsync` the fake keychain refuses, the way a closed
// keychain refuses a write. A refusal must never reach the database key, so the
// fake rejects only the keys listed here.
const failSetKeys = new Set<string>();
// Simulates a native build without SQLCipher: `PRAGMA cipher_version` returns
// no row, exactly as plain SQLite does for an unrecognized pragma.
let hasSQLCipher = true;
// Number of statements that had been prepared when `cipher_version` was
// probed; -1 when it was never probed. Proves the probe precedes `PRAGMA key`.
let cipherProbedAtSqlCount = -1;
let closeCallCount = 0;

// The busy cooldown is measured on `performance.now()`, a monotonic reading, so
// the tests control that same clock. `performance` is in the list for that
// reason; the wall-clock case below steps `Date` on its own to prove it cannot
// stretch the window.
function useMonotonicTestTimers(): void {
  vi.useFakeTimers({
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'Date',
      'setImmediate',
      'clearImmediate',
      'hrtime',
      'performance',
      'Intl',
    ],
  });
}

type FakeExecuteResult = {
  changes: number | bigint;
  lastInsertRowId: number | bigint;
  getAllSync: () => Record<string, unknown>[];
  getFirstSync: () => Record<string, unknown> | null;
};

type FakeStatement = {
  executeSync: (params?: SQLInputValue[]) => FakeExecuteResult;
  executeForRawResultSync: (params?: SQLInputValue[]) => { getAllSync: () => unknown[][] };
};

type FakeDatabase = {
  // Connection setup runs on the raw handle, ahead of Drizzle: `getFirstSync`
  // proves SQLCipher and `execSync` sets the key.
  getFirstSync: (source: string) => Record<string, unknown> | null;
  execSync: (source: string) => void;
  prepareSync: (source: string) => FakeStatement;
  closeAsync: () => Promise<void>;
};

/** A statement whose rows the fake answers itself, computed at execute time. */
function fakeRows(rows: () => Record<string, unknown>[]): FakeStatement {
  return {
    executeSync: () => {
      const values = rows();
      return {
        changes: 0,
        lastInsertRowId: 0,
        getAllSync: () => values,
        getFirstSync: () => values[0] ?? null,
      };
    },
    executeForRawResultSync: () => ({ getAllSync: () => rows().map(row => Object.values(row)) }),
  };
}

/**
 * A statement executed by the handle open when it runs, in expo-sqlite's result
 * shape: a close or a reset between the prepare and the execute must not reach a
 * handle the connection no longer has.
 */
function nativeStatement(source: string): FakeStatement {
  return {
    executeSync: (params = []) => {
      const statement = currentHandle().prepare(source);
      if (statement.columns().length === 0) {
        const { changes, lastInsertRowid } = statement.run(...params);
        return {
          changes,
          lastInsertRowId: lastInsertRowid,
          getAllSync: () => [],
          getFirstSync: () => null,
        };
      }
      const rows = statement.all(...params);
      return {
        changes: 0,
        lastInsertRowId: 0,
        getAllSync: () => rows,
        getFirstSync: () => rows[0] ?? null,
      };
    },
    executeForRawResultSync: (params = []) => {
      // Migration failure seam. Drizzle reads the ledger with `session.values`,
      // which wraps nothing, so this throw is the error the open reports.
      if (failNextMigration && source.includes('__drizzle_migrations')) {
        failNextMigration = false;
        if (failNextMigrationNonError !== undefined) {
          // oxlint-disable-next-line no-throw-literal, typescript-eslint/only-throw-error -- the seam models a caller that throws a non-Error
          throw failNextMigrationNonError;
        }
        throw failNextMigrationCause === undefined
          ? new Error(nextMigrationMessage)
          : new Error(nextMigrationMessage, { cause: failNextMigrationCause });
      }
      return {
        getAllSync: () =>
          currentHandle()
            .prepare(source)
            .all(...params)
            .map(row => Object.values(row)),
      };
    },
  };
}

function createFakeStatement(source: string): FakeStatement {
  // Probe failure seam: a wrong key or corrupt file throws at the probe.
  if (source.includes('sqlite_master')) {
    return fakeRows(() => {
      if (failNextProbe) {
        failNextProbe = false;
        throw new Error(nextProbeMessage);
      }
      if (failEveryProbe) {
        throw new Error(nextProbeMessage);
      }
      return [{ 'count(*)': 0 }];
    });
  }
  return nativeStatement(source);
}

/**
 * The one database every open shares. It is a file, not `:memory:`: a reopen
 * after a close must find the schema and the rows the closed connection wrote,
 * which a fresh in-memory handle can never show.
 */
const databasePath = join(tmpdir(), `kilo-persist-${process.pid}.db`);

/** The handle the open connections use; dropped on close or delete so the next
 * open creates a new one, as the native module does. */
let openHandle: DatabaseSync | undefined = undefined;

function currentHandle(): DatabaseSync {
  openHandle ??= new DatabaseSync(databasePath);
  return openHandle;
}

function closeHandle(): void {
  openHandle?.close();
  openHandle = undefined;
}

/** Drop the handle and its file: the next open starts from an empty database. */
function resetDatabaseFile(): void {
  closeHandle();
  rmSync(databasePath, { force: true });
}

function createFakeDatabase(): FakeDatabase {
  return {
    // SQLCipher presence seam. node:sqlite has no `cipher_version` pragma, so
    // the fake answers it directly.
    getFirstSync: source => {
      sqlLog.push(source);
      if (source.startsWith('PRAGMA cipher_version')) {
        cipherProbedAtSqlCount = sqlLog.length - 1;
        return hasSQLCipher ? { cipher_version: '4.5.5 community' } : null;
      }
      if (source.startsWith('PRAGMA journal_mode')) {
        if (failJournalMode) {
          throw new Error('PRAGMA journal_mode failed');
        }
        return { journal_mode: journalMode };
      }
      return currentHandle().prepare(source).get() ?? null;
    },
    // PRAGMA failure seam: the key call can fail after the handle opened.
    execSync: source => {
      sqlLog.push(source);
      if (source.startsWith('PRAGMA key') && (failEveryPragma || failNextPragma)) {
        failNextPragma = false;
        throw new Error('PRAGMA key failed');
      }
      currentHandle().exec(source);
    },
    prepareSync: source => {
      sqlLog.push(source);
      return createFakeStatement(source);
    },
    closeAsync: async () => {
      closeCallCount += 1;
      if (failClose) {
        throw new Error('handle is stuck open');
      }
      closeHandle();
    },
  };
}

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async (key: string) => store.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => {
    if (failSetKeys.has(key)) {
      throw new Error('keychain refused the write');
    }
    store.set(key, value);
  }),
  deleteItemAsync: vi.fn(async (key: string) => {
    store.delete(key);
  }),
}));

vi.mock('expo-crypto', () => ({
  getRandomBytesAsync: vi.fn(async (byteCount: number) => {
    const bytes = new Uint8Array(byteCount);
    randomCallCount += 1;
    bytes[0] = randomCallCount;
    return bytes;
  }),
}));

vi.mock('expo-sqlite', () => ({
  openDatabaseSync: vi.fn(() => {
    // One live handle to the file, shared by every connection, as the native
    // module keeps one database per name.
    currentHandle();
    return createFakeDatabase();
  }),
  // The native delete drops the file under the handle, so the next open starts
  // from an empty database.
  deleteDatabaseAsync: vi.fn(async () => {
    if (failNextDelete) {
      failNextDelete = false;
      throw new Error('delete failed');
    }
    resetDatabaseFile();
  }),
}));

vi.mock('@sentry/react-native', () => ({
  addBreadcrumb: vi.fn(),
  captureException: vi.fn(),
}));

/* eslint-disable import/first */
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import drizzleMigrations from '../../../drizzle/migrations';
import {
  PERSIST_DB_KEY,
  PERSIST_MIGRATION_FAILURES_KEY,
  PERSIST_RESET_NOTICE_KEY,
} from '@/lib/storage-keys';
import { ProtectedDataUnavailableError, setProtectedDataAvailable } from '@/lib/protected-data';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';
import {
  clearPersistedResetNotice,
  clearScope,
  clearScopePrefix,
  countEntries,
  evictOldestEntries,
  evictOldestEntriesByPrefix,
  getItem,
  getItems,
  isValidDbKey,
  keyPrefixUpperBound,
  listBlankStringCandidates,
  listEntries,
  listEntryValues,
  listKeysByPrefix,
  listOldestKeys,
  listValues,
  MissingSQLCipherError,
  readPersistedResetNotice,
  removeItem,
  removeItemIfValue,
  removeItems,
  removeKeyPrefix,
  resetEncryptedKvOpenForTests,
  setItem,
  setItems,
  setItemWithSignal,
  validateItemKey,
  validateScope,
} from './encrypted-kv';
/* eslint-enable import/first */

beforeEach(() => {
  vi.clearAllMocks();
  store.clear();
  sqlLog.length = 0;
  randomCallCount = 0;
  failNextProbe = false;
  nextProbeMessage = 'file is not a database';
  failNextMigration = false;
  nextMigrationMessage = 'migration failed: disk I/O error';
  failNextMigrationCause = undefined;
  failNextMigrationNonError = undefined;
  failEveryProbe = false;
  failNextPragma = false;
  failEveryPragma = false;
  journalMode = 'wal';
  failJournalMode = false;
  failClose = false;
  failNextDelete = false;
  failSetKeys.clear();
  hasSQLCipher = true;
  cipherProbedAtSqlCount = -1;
  closeCallCount = 0;
  // Each test starts from its own empty file, and the handle is dropped: the
  // recovery tests count opens and closes, so a closed handle must force a new one.
  resetDatabaseFile();
  setProtectedDataAvailable(true);
  resetEncryptedKvOpenForTests();
});

// The fake database is a real file, so the run removes the last one it made.
afterAll(() => {
  resetDatabaseFile();
});

describe('scope and key validation', () => {
  it('rejects an empty scope on every API', async () => {
    await expect(getItem('', 'k')).rejects.toThrow(TypeError);
    await expect(getItems('', ['k'])).rejects.toThrow(TypeError);
    await expect(setItem('', 'k', 'v')).rejects.toThrow(TypeError);
    await expect(setItems('', [{ k: 'k', value: 'v' }])).rejects.toThrow(TypeError);
    await expect(removeItem('', 'k')).rejects.toThrow(TypeError);
    await expect(removeItems('', ['k'])).rejects.toThrow(TypeError);
    await expect(removeItemIfValue('', 'k', 'v')).rejects.toThrow(TypeError);
    await expect(clearScope('')).rejects.toThrow(TypeError);
    await expect(clearScopePrefix('')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('', 'p')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('', 'p')).rejects.toThrow(TypeError);
    await expect(listEntries('')).rejects.toThrow(TypeError);
    await expect(listEntryValues('')).rejects.toThrow(TypeError);
    await expect(listValues('')).rejects.toThrow(TypeError);
  });

  it('rejects an empty key', async () => {
    await expect(getItem('s', '')).rejects.toThrow(TypeError);
    await expect(getItems('s', ['k', ''])).rejects.toThrow(TypeError);
    await expect(setItem('s', '', 'v')).rejects.toThrow(TypeError);
    await expect(setItems('s', [{ k: '', value: 'v' }])).rejects.toThrow(TypeError);
    await expect(removeItem('s', '')).rejects.toThrow(TypeError);
    await expect(removeItems('s', [''])).rejects.toThrow(TypeError);
    await expect(removeItemIfValue('s', '', 'v')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', '')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', '')).rejects.toThrow(TypeError);
  });

  it('rejects a non-string value', async () => {
    await expect(setItem('s', 'k', 123 as unknown as string)).rejects.toThrow(TypeError);
    await expect(setItems('s', [{ k: 'k', value: 123 as unknown as string }])).rejects.toThrow(
      TypeError
    );
    await expect(removeItemIfValue('s', 'k', 123 as unknown as string)).rejects.toThrow(TypeError);
  });

  it('validates before opening the database', async () => {
    await expect(getItem('', 'k')).rejects.toThrow(TypeError);
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
    await expect(removeKeyPrefix('', 'p')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', '')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', 123 as unknown as string)).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', '\uD800')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', '\uDC00')).rejects.toThrow(TypeError);
    await expect(removeKeyPrefix('s', 'a\uD83D')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('', 'p')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', '')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', 123 as unknown as string)).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', '\uD800')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', '\uDC00')).rejects.toThrow(TypeError);
    await expect(listKeysByPrefix('s', 'a\uD83D')).rejects.toThrow(TypeError);
    await expect(clearScopePrefix('\uD800')).rejects.toThrow(TypeError);
    await expect(clearScopePrefix('\uDC00')).rejects.toThrow(TypeError);
    await expect(clearScopePrefix('cache:a\uD83D')).rejects.toThrow(TypeError);
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
  });

  it('validates every key before opening the database', async () => {
    await expect(getItems('', ['k'])).rejects.toThrow(TypeError);
    await expect(getItems('s', ['k', ''])).rejects.toThrow(TypeError);
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
  });

  it('returns an empty map without opening the database for no keys', async () => {
    await expect(getItems('s', [])).resolves.toEqual(new Map());
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
    expect(sqlLog).toHaveLength(0);
  });

  it('validateScope and validateItemKey reject empty input directly', () => {
    expect(() => {
      validateScope('');
    }).toThrow(TypeError);
    expect(() => {
      validateScope('draft:u1');
    }).not.toThrow();
    expect(() => {
      validateItemKey('s', '');
    }).toThrow(TypeError);
    expect(() => {
      validateItemKey('s', 'agent-composer:new');
    }).not.toThrow();
  });
});

describe('SQLCipher presence', () => {
  it('probes cipher_version before setting the key', async () => {
    await setItem('s', 'a', 'x');
    const keyIndex = sqlLog.findIndex(source => source.startsWith('PRAGMA key'));
    expect(keyIndex).toBeGreaterThanOrEqual(0);
    // The probe was the very first statement, so it precedes the key.
    expect(cipherProbedAtSqlCount).toBe(0);
    expect(keyIndex).toBeGreaterThan(cipherProbedAtSqlCount);
    // SQLCipher needs the key before anything reads the file, so the key runs
    // before every Drizzle statement: the probe, the migration, and the query.
    const firstDrizzleIndex = sqlLog.findIndex(
      source => source.includes('sqlite_master') || source.includes('__drizzle_migrations')
    );
    expect(firstDrizzleIndex).toBeGreaterThan(keyIndex);
  });

  it('refuses to open a plaintext database when the build has no SQLCipher', async () => {
    hasSQLCipher = false;
    await expect(setItem('s', 'a', 'x')).rejects.toThrow(MissingSQLCipherError);
    // No key is ever set on an unencrypted handle.
    expect(sqlLog.some(source => source.startsWith('PRAGMA key'))).toBe(false);
  });

  it('never deletes the database when the build has no SQLCipher', async () => {
    hasSQLCipher = false;
    await expect(setItem('s', 'a', 'x')).rejects.toThrow(MissingSQLCipherError);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('reports a missing SQLCipher build exactly once, however many callers arrive', async () => {
    hasSQLCipher = false;
    await expect(setItem('s', 'a', 'x')).rejects.toThrow(MissingSQLCipherError);
    await expect(getItem('s', 'a')).rejects.toThrow(MissingSQLCipherError);
    await expect(clearScope('s')).rejects.toThrow(MissingSQLCipherError);
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(MissingSQLCipherError), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
      fingerprint: ['encrypted-kv-missing-sqlcipher'],
    });
  });
});

describe('single-flight open contract', () => {
  it('opens the database once for concurrent callers', async () => {
    await Promise.all([setItem('s', 'a', 'x'), setItem('s', 'b', 'y')]);
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    await expect(getItem('s', 'a')).resolves.toBe('x');
    await expect(getItem('s', 'b')).resolves.toBe('y');
  });

  it('reuses the opened database for later calls', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await getItem('s', 'a');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
  });

  it('generates a 32-byte hex key and stores it in SecureStore on first open', async () => {
    await setItem('s', 'a', 'x');
    const stored = store.get(PERSIST_DB_KEY);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledWith(32);
  });

  it('reuses the stored key across opens instead of generating a new one', async () => {
    await setItem('s', 'a', 'x');
    const first = store.get(PERSIST_DB_KEY);
    resetEncryptedKvOpenForTests();
    await getItem('s', 'a');
    expect(store.get(PERSIST_DB_KEY)).toBe(first);
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
  });

  it('keys the database with the stored hex key via PRAGMA', async () => {
    await setItem('s', 'a', 'x');
    const key = store.get(PERSIST_DB_KEY);
    expect(key).toBeDefined();
    expect(sqlLog).toContain(`PRAGMA key = "x'${key}'"`);
  });

  it('creates the DEC-01 schema on open by running the generated migration', async () => {
    await setItem('s', 'a', 'x');
    const createSql = sqlLog.find(sql => sql.includes('CREATE TABLE `kv`'));
    expect(createSql).toContain('PRIMARY KEY(`scope`, `k`)');
    expect(createSql).toContain('`updated_at` integer NOT NULL');
    expect(createSql).toContain('`scope` text NOT NULL');
    expect(createSql).toContain('`k` text NOT NULL');
    expect(createSql).toContain('`v` text NOT NULL');
  });

  it('reopens the file without re-running the schema migration', async () => {
    await setItem('s', 'a', 'x');

    // A relaunch: a fresh module state opens the same file again.
    resetEncryptedKvOpenForTests();
    const opensBefore = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;
    sqlLog.length = 0;

    await expect(getItem('s', 'a')).resolves.toBe('x');

    // The second open ran, and the ledger the first one wrote in the file kept
    // it from creating the table again.
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(opensBefore + 1);
    expect(sqlLog.some(sql => sql.includes('CREATE TABLE `kv`'))).toBe(false);
  });
});

describe('transient keychain read', () => {
  it('retries a rejected key read instead of memoizing the open failure', async () => {
    // The keychain read can reject transiently (device just rebooted, keystore
    // still locked). The open must retry it: a memoized rejection here would
    // reject every KV caller for the rest of the process.
    const storedKey = 'a'.repeat(64);
    store.set(PERSIST_DB_KEY, storedKey);
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error('keychain unavailable'));

    await expect(getItem('s', 'k')).resolves.toBeNull();

    // The retry read the stored key and the store opened on it.
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(sqlLog).toContain(`PRAGMA key = "x'${storedKey}'"`);
  });
});

describe('locked device', () => {
  it('waits for unlock before it reads the key or opens the database', async () => {
    store.set(PERSIST_DB_KEY, 'a'.repeat(64));
    setProtectedDataAvailable(false);

    const read = getItem('s', 'k');
    await Promise.resolve();
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled();
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();

    setProtectedDataAvailable(true);
    await expect(read).resolves.toBeNull();
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
  });

  it('never resets the database when the device locks during the open, and opens again after unlock', async () => {
    const storedKey = 'a'.repeat(64);
    store.set(PERSIST_DB_KEY, storedKey);
    failNextProbe = true;
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      setProtectedDataAvailable(false);
      return storedKey;
    });

    await expect(getItem('s', 'k')).rejects.toBeInstanceOf(ProtectedDataUnavailableError);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    expect(closeCallCount).toBe(1);

    setProtectedDataAvailable(true);
    await expect(getItem('s', 'k')).resolves.toBeNull();
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(2);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('opens again after unlock when the key read rejects because the device locked', async () => {
    const storedKey = 'a'.repeat(64);
    store.set(PERSIST_DB_KEY, storedKey);
    const refusal = new Error('keychain refused: device locked');
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      setProtectedDataAvailable(false);
      throw refusal;
    });

    await expect(getItem('s', 'k')).rejects.toBe(refusal);
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();

    // The raw native refusal must not keep the open memo rejected until relaunch.
    setProtectedDataAvailable(true);
    await expect(getItem('s', 'k')).resolves.toBeNull();
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
  });
});

describe('connection configuration', () => {
  it('configures busy_timeout and WAL after the key and before the first schema read', async () => {
    await setItem('s', 'a', 'x');
    const cipherIndex = sqlLog.findIndex(source => source.startsWith('PRAGMA cipher_version'));
    const keyIndex = sqlLog.findIndex(source => source.startsWith('PRAGMA key'));
    const busyIndex = sqlLog.findIndex(source => source.startsWith('PRAGMA busy_timeout'));
    const walIndex = sqlLog.findIndex(source => source.startsWith('PRAGMA journal_mode'));
    const probeIndex = sqlLog.findIndex(source => source.includes('sqlite_master'));

    // The full SQL order: cipher_version, key, busy_timeout, WAL, then the probe.
    expect(cipherIndex).toBe(0);
    expect(keyIndex).toBeGreaterThan(cipherIndex);
    expect(busyIndex).toBeGreaterThan(keyIndex);
    expect(walIndex).toBeGreaterThan(busyIndex);
    expect(probeIndex).toBeGreaterThan(walIndex);
  });

  it('sets a non-zero busy timeout value on the connection', async () => {
    await setItem('s', 'a', 'x');
    const busy = sqlLog.find(source => source.startsWith('PRAGMA busy_timeout'));
    expect(busy).toBe('PRAGMA busy_timeout = 5000');
  });

  it('accepts the journal mode the engine reports when WAL is refused', async () => {
    journalMode = 'delete';
    await setItem('s', 'a', 'x');

    // The store opened, kept its file, and serves reads from it.
    await expect(getItem('s', 'a')).resolves.toBe('x');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    // The refusal is visible in the diagnostic trail without filing an event.
    expect(Sentry.addBreadcrumb).toHaveBeenCalledTimes(1);
    expect(Sentry.addBreadcrumb).toHaveBeenCalledWith({
      category: 'encrypted-kv',
      level: 'warning',
      message: 'journal_mode did not switch to WAL',
      data: { journal_mode: 'delete' },
    });
  });

  it('opens when the engine rejects the journal_mode pragma', async () => {
    failJournalMode = true;
    await setItem('s', 'a', 'x');

    await expect(getItem('s', 'a')).resolves.toBe('x');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.addBreadcrumb).toHaveBeenCalledWith({
      category: 'encrypted-kv',
      level: 'warning',
      message: 'PRAGMA journal_mode = WAL was rejected',
      data: { journal_mode: 'unknown' },
    });
  });

  it('records no journal-mode breadcrumb when WAL takes effect', async () => {
    await setItem('s', 'a', 'x');
    expect(Sentry.addBreadcrumb).not.toHaveBeenCalled();
  });
});

describe('open failure recovery', () => {
  it.each([
    {
      seam: 'probe',
      failOnce: () => {
        failNextProbe = true;
      },
    },
    {
      seam: 'PRAGMA key',
      failOnce: () => {
        failNextPragma = true;
      },
    },
  ])(
    'a failing $seam deletes, regenerates the key, reopens, and reports the reset to Sentry',
    async ({ failOnce }) => {
      failOnce();
      await setItem('s', 'a', 'x');

      // Only the first handle was closed; the recovery-opened one stays open.
      expect(closeCallCount).toBe(1);
      expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
      // A fresh key was generated and stored over the old one.
      expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(2);
      expect(store.get(PERSIST_DB_KEY)).toMatch(/^02[0-9a-f]{62}$/);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
        level: 'warning',
        tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
      });

      // The store works on the recovered database.
      await expect(getItem('s', 'a')).resolves.toBe('x');
    }
  );

  // Every recovery failure reports once, whichever seam fails: the open memo
  // makes one failure reject every later caller, so silence would hide a
  // persistence outage that lasts the rest of the install.
  it.each([
    {
      seam: 'probe',
      failAlways: () => {
        failNextProbe = true;
        failEveryProbe = true;
      },
      recover: () => {
        failEveryProbe = false;
      },
      sentryReports: 1,
    },
    {
      seam: 'PRAGMA key',
      failAlways: () => {
        failEveryPragma = true;
      },
      recover: () => {
        failEveryPragma = false;
      },
      sentryReports: 1,
    },
  ])(
    'a $seam that fails on recovery too closes both handles and rejects every later caller',
    async ({ failAlways, recover, sentryReports }) => {
      failAlways();
      await expect(setItem('s', 'a', 'x')).rejects.toThrow();

      // Both the first handle and the recovery-opened handle were closed.
      expect(closeCallCount).toBe(2);
      expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledTimes(sentryReports);

      // The failed open stays memoized: no second open, no second delete, no
      // second Sentry report, however many callers arrive.
      recover();
      await expect(setItem('s', 'a', 'x')).rejects.toThrow();
      await expect(getItem('s', 'a')).rejects.toThrow();
      expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(2);
      expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledTimes(sentryReports);

      // A relaunch (a fresh module) opens cleanly again.
      resetEncryptedKvOpenForTests();
      await expect(setItem('s', 'a', 'x')).resolves.toBeUndefined();
    }
  );

  it('aborts the reset without opening a second connection when the previous handle does not close', async () => {
    failNextProbe = true;
    failClose = true;
    await expect(setItem('s', 'a', 'x')).rejects.toThrow('file is not a database');

    // The probed handle never closed, so recovery must not delete the file or
    // open a second connection to it.
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    // The original open error is reported under the existing subsystem tag.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });
  });

  it('aborts the reset when the failed open could not close its handle', async () => {
    failNextPragma = true;
    failClose = true;
    await expect(setItem('s', 'a', 'x')).rejects.toThrow('PRAGMA key failed');

    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });
  });
});

describe('reset notice marker', () => {
  it.each([
    {
      path: 'a probe failure',
      reset: () => {
        failNextProbe = true;
      },
    },
    {
      path: 'a corruption inside the migration',
      reset: () => {
        failNextMigration = true;
        nextMigrationMessage = 'database disk image is malformed';
      },
    },
  ])('$path leaves the marker the notice reads', async ({ reset }) => {
    reset();
    await setItem('s', 'a', 'x');

    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBe('1');
  });

  it('the three-strike migration reset leaves the marker', async () => {
    // A healthy launch writes, then the count climbs across relaunches.
    await setItem('draft:u1', 'k', 'v');

    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    // A kept file is not a loss, so no notice may appear.
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();

    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();

    // The third failure reaches the threshold and deletes the file.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).resolves.toBeNull();
    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBe('1');
  });

  it('a counted migration failure that keeps the file leaves the marker unset', async () => {
    await setItem('draft:u1', 'k', 'v');

    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();
  });

  it('a busy failure that keeps the file leaves the marker unset', async () => {
    await setItem('draft:u1', 'k', 'v');

    failNextMigration = true;
    nextMigrationMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();
  });

  it('reads the marker after a reset and reads it as cleared once it is deleted', async () => {
    failNextProbe = true;
    await setItem('s', 'a', 'x');

    await expect(readPersistedResetNotice()).resolves.toBe(true);

    await clearPersistedResetNotice();
    await expect(readPersistedResetNotice()).resolves.toBe(false);
  });

  it('reads the flag on the very launch whose open performs the reset', async () => {
    // No open has run yet, exactly as on the launch that finds the file
    // unreadable: the read arrives before the open, and the reset writes the
    // marker inside it. A reader that raced the open would answer false and the
    // loss would show as an ordinary empty store until the next relaunch.
    failNextProbe = true;

    await expect(readPersistedResetNotice()).resolves.toBe(true);
  });

  it('reads only the flag value as a notice', async () => {
    store.set(PERSIST_RESET_NOTICE_KEY, 'yes');

    await expect(readPersistedResetNotice()).resolves.toBe(false);
  });

  it('a refused delete leaves no marker and still rejects the open', async () => {
    failNextProbe = true;
    failNextDelete = true;

    await expect(setItem('s', 'a', 'x')).rejects.toThrow('delete failed');

    // The file was never removed, so no notice may claim a loss.
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });
  });

  it('a refused marker write still recreates the store and reports the refusal', async () => {
    // The keychain refuses the marker while protected data reads as available,
    // so `writeStoredValueSafe` answers `false` on its own. The delete already
    // removed the data, so a silent refusal would leave the person with neither
    // the notice nor any record of the loss.
    failSetKeys.add(PERSIST_RESET_NOTICE_KEY);
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    try {
      failNextProbe = true;

      // The recovery completes: a refused marker is reported, not fatal.
      await expect(setItem('s', 'a', 'x')).resolves.toBeUndefined();
    } finally {
      setTelemetrySink(null);
    }

    // The data was removed and the store was recreated under a fresh key.
    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(store.get(PERSIST_DB_KEY)).toMatch(/^02[0-9a-f]{62}$/);
    await expect(getItem('s', 'a')).resolves.toBe('x');
    // The marker did not land, which is exactly what the report has to say.
    expect(store.get(PERSIST_RESET_NOTICE_KEY)).toBeUndefined();
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith(PERSIST_RESET_NOTICE_KEY, '1');

    // The secure-store helper still reports its own failed write.
    expect(events).toContainEqual(
      expect.objectContaining({
        level: 'warning',
        tags: { 'error.subsystem': 'secure_store', 'error.operation': 'write' },
      })
    );
    // The reset is still reported under its own operation, and the marker
    // refusal carries its own tag so the two never merge into one issue.
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset-notice-marker' },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });
});

describe('migration failure keeps the database', () => {
  it('a_migration_failure_does_not_delete_the_file_or_regenerate_the_key', async () => {
    // A healthy open stores a value and the key it opened with.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);
    expect(storedKey).toBeDefined();

    // The next launch fails its migration.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();

    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');

    // The second open ran and closed its handle.
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(2);
    expect(closeCallCount).toBe(1);
    // The file and the key stay: this branch never deletes or rekeys.
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    // The failure is reported once, under the migration operation tag.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'migration' },
    });
  });

  it('the_stored_value_survives_a_migration_failure_to_a_later_launch', async () => {
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(1);

    // The next launch fails its migration and keeps the file and the key.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(2);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);

    // A launch after the failure reopens the same file and reads the value.
    failNextMigration = false;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).resolves.toBe('v');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(3);
  });

  it('a_probe_failure_still_deletes_the_file_and_regenerates_the_key', async () => {
    failNextProbe = true;
    await setItem('s', 'a', 'x');

    // A probe failure keeps the delete-and-recreate recovery, key included.
    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(2);
    expect(store.get(PERSIST_DB_KEY)).toMatch(/^02[0-9a-f]{62}$/);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });

    await expect(getItem('s', 'a')).resolves.toBe('x');
  });

  it('a_corrupt_page_that_fails_inside_the_migration_resets_like_a_probe_failure', async () => {
    failNextMigration = true;
    nextMigrationMessage = 'database disk image is malformed';
    await setItem('s', 'a', 'x');

    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(2);
    expect(store.get(PERSIST_DB_KEY)).toMatch(/^02[0-9a-f]{62}$/);
    // One report: the reset, not a second migration capture for the same file.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });

    await expect(getItem('s', 'a')).resolves.toBe('x');
  });

  it('a_corruption_signal_wrapped_by_the_driver_resets_too', async () => {
    // The driver wraps a failed statement and keeps the engine error in
    // `cause`. The corruption check follows that chain.
    failNextMigration = true;
    nextMigrationMessage = "Failed to run the query 'CREATE TABLE ...'";
    failNextMigrationCause = new Error('file is not a database');
    await setItem('s', 'a', 'x');

    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });
    await expect(getItem('s', 'a')).resolves.toBe('x');
  });

  it('a_busy_signal_wrapped_by_the_driver_keeps_the_file', async () => {
    // The driver wraps a failed statement and keeps the engine error in
    // `cause`. A lock is no corruption signal, so the file stays.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    failNextMigration = true;
    nextMigrationMessage = "Failed to run the query 'CREATE TABLE ...'";
    failNextMigrationCause = new Error('database is locked');
    resetEncryptedKvOpenForTests();

    await expect(getItem('draft:u1', 'k')).rejects.toThrow(/Failed to run the query/);

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
    });
  });

  it('a_busy_message_inside_the_migration_keeps_the_file', async () => {
    // A lock that surfaces inside `migrate()` is still a lock: the migration
    // non-corruption branch routes it to the open report, and the file and
    // the key stay.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    failNextMigration = true;
    nextMigrationMessage = 'database is locked';
    resetEncryptedKvOpenForTests();

    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    // A lock is transient, so it never spends one of the bounded recovery
    // attempts: the counter item is untouched.
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
    });
  });

  it('a_non_error_migration_rejection_keeps_the_file', async () => {
    // A throw that is not an Error must never reach the destructive reset.
    failNextMigration = true;
    nextMigrationMessage = 'threw a string';
    failNextMigrationNonError = 'migration exploded';
    await expect(setItem('s', 'a', 'x')).rejects.toThrow('migration exploded');

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith('migration exploded', {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'migration' },
    });
  });

  it('consecutive_migration_failures_fall_back_to_the_reset_recovery', async () => {
    // A healthy launch opens and writes.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);
    expect(storedKey).toBeDefined();
    const openCalls = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;

    // Three launches whose migration fails the same non-transient way. The
    // file keeps until the threshold; each `resetEncryptedKvOpenForTests`
    // models a relaunch, so every launch starts from the stored count.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(openCalls + 1);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBe('1');
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'error',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'migration' },
    });

    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(openCalls + 2);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBe('2');
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);

    // Each failed launch files its own migration report; drop those so the
    // reset launch below is judged on its own captures.
    vi.mocked(Sentry.captureException).mockClear();

    // The third consecutive failure reaches the threshold: delete-and-recreate.
    // The recovery opens a fresh empty file, so this call resolves — a null
    // read from the recreated store — instead of rejecting.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).resolves.toBeNull();
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(openCalls + 4);
    expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(2);
    expect(store.get(PERSIST_DB_KEY)).toMatch(/^02[0-9a-f]{62}$/);
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBeUndefined();
    // One report for the whole launch: the reset. No further migration
    // capture for the same failure, and no capture for the clean reopen.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
    });

    // The reset wiped the recreated file, so this write lands on empty rows.
    // It also proves the fresh file serves reads: the pre-failure value is
    // gone with the file it lived in.
    failNextMigration = false;
    resetEncryptedKvOpenForTests();
    await setItem('draft:u1', 'k', 'after');
    await expect(getItem('draft:u1', 'k')).resolves.toBe('after');
  });

  it('a_successful_migration_clears_the_failure_count', async () => {
    // Two failed launches keep the file and count up.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBe('1');

    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBe('2');
    const storedKey = store.get(PERSIST_DB_KEY);

    // A launch that migrates cleanly clears the count.
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).resolves.toBeNull();
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBeUndefined();

    // Counting starts over: one more failed launch keeps the file and the key.
    failNextMigration = true;
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('migration failed: disk I/O error');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBe('1');
  });

  it('an_engine_limit_keeps_the_file_and_spends_no_recovery_attempt', async () => {
    // A full disk, a read-only file, or a denied permission is not a verdict
    // about the file: the recreated file meets the same limit, so the reset
    // would drop the chats and conversation tables for nothing. More launches
    // than the threshold prove the streak never counts these.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    for (const message of [
      'SQLITE_FULL: database or disk is full',
      'attempt to write a readonly database',
      'access permission denied',
      'unable to open database file',
    ]) {
      failNextMigration = true;
      nextMigrationMessage = message;
      resetEncryptedKvOpenForTests();

      // eslint-disable-next-line no-await-in-loop -- each message must fail its own launch before the next
      await expect(getItem('draft:u1', 'k')).rejects.toThrow(message);

      expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
      expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
      expect(store.get(PERSIST_MIGRATION_FAILURES_KEY)).toBeUndefined();
      // The failure is about the engine, like a lock that surfaces inside the
      // migration, so it reports under the open operation rather than the
      // migration one.
      expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
        level: 'warning',
        tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
      });
      vi.mocked(Sentry.captureException).mockClear();
    }
  });

  it('a_probe_failure_that_reports_an_engine_limit_keeps_the_file', async () => {
    // The probe can report the engine rather than the file. A full disk or a
    // denied permission cannot be fixed by deleting the store, so the file and
    // the key stay and the failure is reported under the open operation.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    failNextProbe = true;
    nextProbeMessage = 'unable to open database file';
    resetEncryptedKvOpenForTests();

    await expect(getItem('draft:u1', 'k')).rejects.toThrow('unable to open database file');

    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
    });
  });
});

describe('busy open failure keeps the database', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a_locked_probe_does_not_delete_the_file_or_regenerate_the_key', async () => {
    // A healthy open stores a value and the key it opened with.
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);
    expect(storedKey).toBeDefined();

    // The next launch reaches the probe while another connection holds the
    // file.
    failNextProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();

    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    // The failed open closed its handle: the native module keeps one
    // connection per database name.
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(2);
    expect(closeCallCount).toBe(1);
    // The file and the key stay: a lock says nothing about either.
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);
    // The failure is reported once, as a warning under the open operation.
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
    });
  });

  it('a_busy_failure_drops_the_open_memo_so_the_next_caller_retries', async () => {
    // A lock is transient: the memo must not keep rejecting every caller for
    // the rest of the process. No test-only reset between the two calls.
    await setItem('draft:u1', 'k', 'v');

    failNextProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    // The very next caller retries the open and succeeds once the seam's
    // one-shot probe failure is spent. The cooldown starts on the failure,
    // so this first retry still runs.
    await expect(getItem('draft:u1', 'k')).resolves.toBe('v');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(3);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('a_second_busy_failure_inside_the_cooldown_fails_fast_and_reopens_after_the_window', async () => {
    useMonotonicTestTimers();
    await setItem('draft:u1', 'k', 'v');

    // First busy failure: the memo drops, the cooldown window starts.
    failEveryProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    // The owed retry runs and fails busy again: the memo now holds this
    // rejection and the cooldown covers it.
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    const opensAfterSecondFailure = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;

    // A caller inside the window gets the memoized rejection: no further open
    // attempt blocks the JS thread for the busy timeout, and no further event
    // files.
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(opensAfterSecondFailure);
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);

    // The window passes with the lock held: one open per window. The attempt
    // fails busy again and restarts the window.
    vi.advanceTimersByTime(11_000);
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBeGreaterThan(
      opensAfterSecondFailure
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);

    // The lock clears and a caller arrives after the new window: the store
    // reopens the same file, and nothing was deleted or rekeyed.
    failEveryProbe = false;
    vi.advanceTimersByTime(11_000);
    await expect(getItem('draft:u1', 'k')).resolves.toBe('v');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('concurrent_callers_share_one_reopen_after_the_cooldown_window', async () => {
    // The window-expiry branch claims the retry: it clears `busyMemoRejected`
    // before it drops the memo. Without the claim, a second caller that
    // arrives while the reopen is still in flight passes the same guard and
    // starts another open, whose rejection then memoizes.
    useMonotonicTestTimers();
    await setItem('draft:u1', 'k', 'v');

    // First busy failure: the memo drops, the window starts.
    failEveryProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    // The window passes, but the reopen stalls in the keychain read until the
    // deferred resolver fires, so the two callers below overlap it.
    failEveryProbe = false;
    vi.advanceTimersByTime(11_000);
    const { promise: keyReadStarted, resolve: markStarted } = Promise.withResolvers<undefined>();
    const { promise: keyRead, resolve: releaseKeyRead } = Promise.withResolvers<string | null>();
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(() => {
      markStarted(undefined);
      return keyRead;
    });

    const first = getItem('draft:u1', 'k');
    await keyReadStarted;
    const second = getItem('draft:u1', 'k');
    releaseKeyRead(store.get(PERSIST_DB_KEY) ?? null);

    await expect(Promise.all([first, second])).resolves.toEqual(['v', 'v']);
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(3);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('the_stored_value_survives_a_locked_probe_to_a_later_launch', async () => {
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    failNextProbe = true;
    nextProbeMessage = 'SQLITE_BUSY: database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('SQLITE_BUSY');
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);

    // A launch after the lock is gone reopens the same file and reads the
    // value the failed open never touched.
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).resolves.toBe('v');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('a_busy_failure_after_a_dropped_memo_starts_a_new_cooldown', async () => {
    // The cooldown belongs to the episode its memo recorded. Once the memo is
    // dropped for another reason, the next busy failure is the first of a new
    // episode: the caller after it retries at once instead of failing fast for
    // what is left of the old window.
    useMonotonicTestTimers();
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY) ?? null;

    // A busy failure drops the memo and arms the cooldown.
    failEveryProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');

    // The device locks during the open: the memo drops, the file is untouched.
    failNextProbe = true;
    vi.mocked(SecureStore.getItemAsync).mockImplementationOnce(async () => {
      setProtectedDataAvailable(false);
      return storedKey;
    });
    await expect(getItem('draft:u1', 'k')).rejects.toBeInstanceOf(ProtectedDataUnavailableError);
    setProtectedDataAvailable(true);
    vi.advanceTimersByTime(1000);

    // The lock is still held. The first caller's failure is the first of the
    // new episode, so the caller after it runs another open at once.
    failEveryProbe = true;
    nextProbeMessage = 'database is locked';
    const opensBefore = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(opensBefore + 1);
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(opensBefore + 2);
  });

  it('a_wall_clock_step_backwards_does_not_stretch_the_cooldown', async () => {
    // A device clock correction steps `Date.now()` backwards. The cooldown runs
    // on its own monotonic reading, so the memoized rejection still ends with
    // the window instead of lasting until the clock catches up.
    useMonotonicTestTimers();
    await setItem('draft:u1', 'k', 'v');

    failEveryProbe = true;
    nextProbeMessage = 'database is locked';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    const opensInsideWindow = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;

    // A clock correction an hour backwards, then a caller inside the window:
    // the memoized rejection still fails fast with no further open.
    vi.setSystemTime(Date.now() - 3_600_000);
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(SQLite.openDatabaseSync).toHaveBeenCalledTimes(opensInsideWindow);

    // The window ends on the monotonic reading: the next caller reopens the
    // same file, and nothing was deleted.
    vi.advanceTimersByTime(11_000);
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database is locked');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBeGreaterThan(opensInsideWindow);
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
  });

  it('an_engine_limit_drops_the_open_memo_and_retries_like_a_lock', async () => {
    // Unlike a lock, an engine limit can clear while the app keeps running:
    // disk space is freed or a permission is restored. The memo must not hold
    // the rejection until relaunch, so the limit reuses the busy retry and its
    // cooldown instead of disabling the store for the rest of the process.
    useMonotonicTestTimers();
    await setItem('draft:u1', 'k', 'v');
    const storedKey = store.get(PERSIST_DB_KEY);

    // A full disk fails the probe: the memo drops and the cooldown starts.
    failEveryProbe = true;
    nextProbeMessage = 'SQLITE_FULL: database or disk is full';
    resetEncryptedKvOpenForTests();
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database or disk is full');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(store.get(PERSIST_DB_KEY)).toBe(storedKey);

    // The second caller retries the open at once: the first failure dropped
    // the memo instead of holding the rejection until relaunch.
    const opensAfterFirstFailure = vi.mocked(SQLite.openDatabaseSync).mock.calls.length;
    const reportsAfterFirstFailure = vi.mocked(Sentry.captureException).mock.calls.length;
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database or disk is full');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(opensAfterFirstFailure + 1);
    expect(vi.mocked(Sentry.captureException).mock.calls.length).toBe(reportsAfterFirstFailure + 1);

    // A caller inside the window gets the memoized rejection: no second open
    // attempt blocks the JS thread and no second event files.
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database or disk is full');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBe(opensAfterFirstFailure + 1);
    expect(vi.mocked(Sentry.captureException).mock.calls.length).toBe(reportsAfterFirstFailure + 1);

    // The window passes: one open per window. The limit is still in force.
    vi.advanceTimersByTime(11_000);
    await expect(getItem('draft:u1', 'k')).rejects.toThrow('database or disk is full');
    expect(vi.mocked(SQLite.openDatabaseSync).mock.calls.length).toBeGreaterThan(
      opensAfterFirstFailure
    );

    // The limit lifts inside the new window: the next caller reopens the same
    // file and reads the value the failed opens never touched.
    failEveryProbe = false;
    vi.advanceTimersByTime(11_000);
    await expect(getItem('draft:u1', 'k')).resolves.toBe('v');
    expect(SQLite.deleteDatabaseAsync).not.toHaveBeenCalled();
    expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
  });
});

describe('database key validation', () => {
  it('isValidDbKey accepts exactly 64 lowercase hex characters', () => {
    expect(isValidDbKey('a'.repeat(64))).toBe(true);
    expect(isValidDbKey('0123456789abcdef'.repeat(4))).toBe(true);
  });

  it('isValidDbKey rejects anything else', () => {
    expect(isValidDbKey('A'.repeat(64))).toBe(false);
    expect(isValidDbKey('a'.repeat(63))).toBe(false);
    expect(isValidDbKey('a'.repeat(65))).toBe(false);
    expect(isValidDbKey('g'.repeat(64))).toBe(false);
    expect(isValidDbKey('')).toBe(false);
    expect(isValidDbKey('not-a-hex-key')).toBe(false);
  });

  it.each([
    { kind: 'non-hex', tamperedKey: 'tampered-key-not-hex', forbidden: "x'tampered-key-not-hex'" },
    { kind: 'non-lowercase hex', tamperedKey: 'A'.repeat(64), forbidden: 'AAAAAAAA' },
    { kind: 'wrong-length hex', tamperedKey: 'a'.repeat(32), forbidden: "x'a".repeat(32) },
  ])(
    'never interpolates a $kind key and recovers with a fresh key',
    async ({ tamperedKey, forbidden }) => {
      store.set(PERSIST_DB_KEY, tamperedKey);
      await setItem('s', 'a', 'x');

      // The tampered key never reached PRAGMA interpolation.
      expect(sqlLog.some(sql => sql.includes(forbidden))).toBe(false);
      // Recovery deleted the database, generated a fresh key, and reopened.
      expect(SQLite.deleteDatabaseAsync).toHaveBeenCalledWith('kilo-persist.db');
      expect(Crypto.getRandomBytesAsync).toHaveBeenCalledTimes(1);
      const stored = store.get(PERSIST_DB_KEY);
      expect(stored).toMatch(/^[0-9a-f]{64}$/);
      expect(sqlLog).toContain(`PRAGMA key = "x'${stored}'"`);
      // No handle was opened for the tampered key, so only the fresh one is open.
      expect(closeCallCount).toBe(0);

      // The store works on the recovered database.
      await expect(getItem('s', 'a')).resolves.toBe('x');
    }
  );
});

describe('cancelled writes after the database await', () => {
  it.each(['write', 'delete'])('does not execute an aborted %s', async operation => {
    await setItem('s', 'key', 'original');
    const controller = new AbortController();
    const pending =
      operation === 'write'
        ? setItemWithSignal('s', 'key', { value: 'replacement', signal: controller.signal })
        : removeItem('s', 'key', controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
    await expect(getItem('s', 'key')).resolves.toBe('original');
  });
});

describe('kv behavior', () => {
  it('stores and reads a value', async () => {
    await setItem('draft:u1', 'agent-composer:new', 'hello');
    await expect(getItem('draft:u1', 'agent-composer:new')).resolves.toBe('hello');
  });

  it('returns null for a missing key', async () => {
    await expect(getItem('draft:u1', 'missing')).resolves.toBeNull();
  });

  it('getItems reads present keys in one deduplicated statement and isolates scopes', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('other', 'a', 'z');
    sqlLog.length = 0;

    const found = await getItems('s', ['a', 'b', 'a', 'missing']);

    expect(Object.fromEntries(found)).toEqual({ a: 'x', b: 'y' });
    expect(found.has('missing')).toBe(false);
    expect(sqlLog).toHaveLength(1);
  });

  it('getItems chunks keys to stay within SQLite bind-parameter limits', async () => {
    const keys = Array.from({ length: 501 }, (_, index) => `key-${index}`);
    await Promise.all(keys.map(key => setItem('s', key, `value-${key}`)));
    sqlLog.length = 0;

    const found = await getItems('s', keys);

    expect(found.size).toBe(501);
    expect(found.get('key-0')).toBe('value-key-0');
    expect(found.get('key-500')).toBe('value-key-500');
    expect(sqlLog).toHaveLength(2);
  });

  it('upserts in place: value and updated_at update, row count stays one', async () => {
    await setItem('s', 'k', 'one');
    const before = await listEntries('s');
    await setItem('s', 'k', 'two');
    await expect(getItem('s', 'k')).resolves.toBe('two');
    const after = await listEntries('s');
    expect(after).toHaveLength(1);
    expect(after[0]?.updatedAt).toBeGreaterThanOrEqual(before[0]?.updatedAt ?? 0);
  });

  it('keeps distinct keys within a scope and across scopes', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('other', 'a', 'z');
    await expect(getItem('s', 'a')).resolves.toBe('x');
    await expect(getItem('s', 'b')).resolves.toBe('y');
    await expect(getItem('other', 'a')).resolves.toBe('z');
  });

  it('removes a single key', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await removeItem('s', 'a');
    await expect(getItem('s', 'a')).resolves.toBeNull();
    await expect(getItem('s', 'b')).resolves.toBe('y');
  });

  it('removeItem on a missing key is a no-op', async () => {
    await expect(removeItem('s', 'missing')).resolves.toBeUndefined();
  });

  it('removeItemIfValue removes only the matching value', async () => {
    await setItem('s', 'a', 'x');

    // A newer write replaced the value: the stale caller's conditional delete
    // must not remove it.
    await setItem('s', 'a', 'y');
    await expect(removeItemIfValue('s', 'a', 'x')).resolves.toBe(false);
    await expect(getItem('s', 'a')).resolves.toBe('y');

    // The current value matches: the delete runs.
    await expect(removeItemIfValue('s', 'a', 'y')).resolves.toBe(true);
    await expect(getItem('s', 'a')).resolves.toBeNull();
  });

  it('removeItemIfValue leaves other keys and scopes alone', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'x');
    await setItem('other', 'a', 'x');

    await expect(removeItemIfValue('s', 'a', 'x')).resolves.toBe(true);

    await expect(getItem('s', 'a')).resolves.toBeNull();
    await expect(getItem('s', 'b')).resolves.toBe('x');
    await expect(getItem('other', 'a')).resolves.toBe('x');
  });

  it('clearScope removes only the exact scope', async () => {
    await setItem('cache:u1:1', 'a', 'x');
    await setItem('cache:u2:1', 'a', 'y');
    await clearScope('cache:u1:1');
    await expect(getItem('cache:u1:1', 'a')).resolves.toBeNull();
    await expect(getItem('cache:u2:1', 'a')).resolves.toBe('y');
  });

  it('clearScopePrefix removes every scope starting with the prefix', async () => {
    await setItem('cache:u1:1', 'a', 'x');
    await setItem('cache:u12:1', 'a', 'y');
    await setItem('draft:u1', 'b', 'z');
    await clearScopePrefix('cache:u1');
    await expect(getItem('cache:u1:1', 'a')).resolves.toBeNull();
    await expect(getItem('cache:u12:1', 'a')).resolves.toBeNull();
    await expect(getItem('draft:u1', 'b')).resolves.toBe('z');
  });

  it('clearScopePrefix deletes in one primary-key range statement without a full scan', async () => {
    await setItem('cache:u1:1', 'a', 'x');
    await setItem('cache:u12:1', 'a', 'y');
    await setItem('draft:u1', 'b', 'z');
    sqlLog.length = 0;

    await clearScopePrefix('cache:u1');

    expect(sqlLog).toHaveLength(1);
    const deleteSql = sqlLog[0] ?? '';
    expect(deleteSql.toLowerCase()).not.toContain('like');
    const paramCount = (deleteSql.match(/\?/g) ?? []).length;
    const rows = currentHandle()
      .prepare(`EXPLAIN QUERY PLAN ${deleteSql}`)
      .all(...(['cache:u1', 'cache:u2'] as const).slice(0, paramCount));
    const plan = rows.map(row => (row as { detail?: string }).detail ?? '').join('\n');
    expect(plan).toMatch(/USING INDEX (sqlite_autoindex_kv_1|kv_scope_updated_at)/);
    expect(plan).not.toContain('SCAN');
  });

  it('clearScopePrefix matches SQL wildcard characters literally', async () => {
    await setItem('cache:a%:one', 'k', 'x');
    await setItem('cache:ax:one', 'k', 'keep');
    await setItem('cache:a_:one', 'k', 'y');
    await setItem('cache:ay:one', 'k', 'keep');

    await clearScopePrefix('cache:a%:');
    await expect(getItem('cache:a%:one', 'k')).resolves.toBeNull();
    await expect(getItem('cache:ax:one', 'k')).resolves.toBe('keep');

    await clearScopePrefix('cache:a_:');
    await expect(getItem('cache:a_:one', 'k')).resolves.toBeNull();
    await expect(getItem('cache:ay:one', 'k')).resolves.toBe('keep');
  });

  it('clearScopePrefix matches scopes case-sensitively', async () => {
    await setItem('Cache:u1:1', 'k', 'upper');
    await setItem('cache:u1:1', 'k', 'lower');

    await clearScopePrefix('cache:u1');

    await expect(getItem('cache:u1:1', 'k')).resolves.toBeNull();
    await expect(getItem('Cache:u1:1', 'k')).resolves.toBe('upper');
  });

  it('clearScopePrefix handles Unicode boundaries and the maximum code point', async () => {
    await setItem('\u{D7FF}a', 'k', 'x');
    await setItem('\u{E000}a', 'k', 'keep');
    await clearScopePrefix('\u{D7FF}');
    await expect(getItem('\u{D7FF}a', 'k')).resolves.toBeNull();
    await expect(getItem('\u{E000}a', 'k')).resolves.toBe('keep');

    await setItem('\u{10FFFF}a', 'k', 'x');
    await setItem('\u{10FFFF}', 'k', 'y');
    await setItem('\u{FFFD}', 'k', 'keep');
    await setItem('\u{1F600}a', 'k', 'astral');
    await clearScopePrefix('\u{10FFFF}');
    await expect(getItem('\u{10FFFF}a', 'k')).resolves.toBeNull();
    await expect(getItem('\u{10FFFF}', 'k')).resolves.toBeNull();
    await expect(getItem('\u{FFFD}', 'k')).resolves.toBe('keep');
    await expect(getItem('\u{1F600}a', 'k')).resolves.toBe('astral');
    await clearScopePrefix('\u{1F600}');
    await expect(getItem('\u{1F600}a', 'k')).resolves.toBeNull();
    await expect(getItem('\u{FFFD}', 'k')).resolves.toBe('keep');
  });

  it('clearScopePrefix on a user prefix clears every schema version, and nothing else', async () => {
    // The sign-out prefix `cache:<userId>:`, on the real SQL engine: it must
    // cover both schema versions of that user and leave the other account's
    // cache and the user's drafts alone.
    await setItem('cache:u1:1', 'read-cache', 'x');
    await setItem('cache:u1:2', 'read-cache', 'x2');
    await setItem('cache:u12:1', 'read-cache', 'y');
    await setItem('draft:u1', 'agent-composer:new', 'z');

    await clearScopePrefix('cache:u1:');

    await expect(getItem('cache:u1:1', 'read-cache')).resolves.toBeNull();
    await expect(getItem('cache:u1:2', 'read-cache')).resolves.toBeNull();
    await expect(getItem('cache:u12:1', 'read-cache')).resolves.toBe('y');
    await expect(getItem('draft:u1', 'agent-composer:new')).resolves.toBe('z');
  });

  it('clearScopePrefix does not remove scopes that only contain the prefix later', async () => {
    await setItem('cache:u1:1', 'a', 'x');
    await setItem('mycache:u1', 'b', 'z');
    await clearScopePrefix('cache:u1');
    await expect(getItem('cache:u1:1', 'a')).resolves.toBeNull();
    await expect(getItem('mycache:u1', 'b')).resolves.toBe('z');
  });

  it('clearScopePrefix with a full scope string matches only that scope', async () => {
    await setItem('cache:u1:1', 'a', 'x');
    await setItem('cache:u12:1', 'a', 'y');
    await clearScopePrefix('cache:u1:1');
    await expect(getItem('cache:u1:1', 'a')).resolves.toBeNull();
    await expect(getItem('cache:u12:1', 'a')).resolves.toBe('y');
  });

  it('removeKeyPrefix removes every key with the prefix in one statement and isolates scopes', async () => {
    await setItem('s', 'session:ref-1', 'x');
    await setItem('s', 'session:ref-2', 'y');
    await setItem('s', 'session:other:a', 'z');
    await setItem('s', 'session-extra:ref-1', 'keep');
    await setItem('s', 'other', 'keep');
    await setItem('other-scope', 'session:ref-1', 'keep');
    sqlLog.length = 0;

    await removeKeyPrefix('s', 'session:');

    expect(sqlLog).toHaveLength(1);
    await expect(getItem('s', 'session:ref-1')).resolves.toBeNull();
    await expect(getItem('s', 'session:ref-2')).resolves.toBeNull();
    await expect(getItem('s', 'session:other:a')).resolves.toBeNull();
    await expect(getItem('s', 'session-extra:ref-1')).resolves.toBe('keep');
    await expect(getItem('s', 'other')).resolves.toBe('keep');
    await expect(getItem('other-scope', 'session:ref-1')).resolves.toBe('keep');
  });

  it('removeKeyPrefix matches SQL wildcard characters literally', async () => {
    await setItem('s', 'a%:one', 'x');
    await setItem('s', 'ax:one', 'keep');
    await setItem('s', 'a_:one', 'y');
    await setItem('s', 'ay:one', 'keep');

    await removeKeyPrefix('s', 'a%:');
    await expect(getItem('s', 'a%:one')).resolves.toBeNull();
    await expect(getItem('s', 'ax:one')).resolves.toBe('keep');

    await removeKeyPrefix('s', 'a_:');
    await expect(getItem('s', 'a_:one')).resolves.toBeNull();
    await expect(getItem('s', 'ay:one')).resolves.toBe('keep');
  });

  it('listKeysByPrefix returns scoped prefixed keys in ascending primary-key order in one statement', async () => {
    await setItem('s', 'p:b', 'x');
    await setItem('s', 'p:a', 'x');
    await setItem('s', 'p:c', 'x');
    await setItem('s', 'q:a', 'x');
    await setItem('s', 'p', 'x');
    await setItem('other', 'p:a', 'x');
    sqlLog.length = 0;

    await expect(listKeysByPrefix('s', 'p:')).resolves.toEqual(['p:a', 'p:b', 'p:c']);
    expect(sqlLog).toHaveLength(1);
    await expect(listKeysByPrefix('s', 'missing:')).resolves.toEqual([]);
  });

  it('listKeysByPrefix matches SQL wildcard characters literally', async () => {
    await setItem('s', 'a%:one', 'x');
    await setItem('s', 'ax:one', 'x');
    await setItem('s', 'a_:one', 'x');
    await setItem('s', 'ay:one', 'x');

    await expect(listKeysByPrefix('s', 'a%:')).resolves.toEqual(['a%:one']);
    await expect(listKeysByPrefix('s', 'a_:')).resolves.toEqual(['a_:one']);
  });

  it('listKeysByPrefix handles Unicode boundaries and the maximum code point', async () => {
    await setItem('s', '\u{D7FF}a', 'x');
    await setItem('s', '\u{E000}a', 'x');
    await setItem('s', '\u{10FFFF}a', 'x');
    await setItem('s', '\u{10FFFF}', 'x');
    await setItem('s', '\u{FFFD}', 'x');
    await setItem('s', '\u{1F600}a', 'x');
    await setItem('s', 'a\u{E000}', 'x');
    await setItem('s', 'a\u{1F600}', 'x');

    await expect(listKeysByPrefix('s', '\u{D7FF}')).resolves.toEqual(['\u{D7FF}a']);
    await expect(listKeysByPrefix('s', '\u{10FFFF}')).resolves.toEqual([
      '\u{10FFFF}',
      '\u{10FFFF}a',
    ]);
    await expect(listKeysByPrefix('s', '\u{1F600}')).resolves.toEqual(['\u{1F600}a']);
    // SQLite's UTF-8 BINARY order sorts the BMP character before the astral one.
    await expect(listKeysByPrefix('s', 'a')).resolves.toEqual(['a\u{E000}', 'a\u{1F600}']);
  });

  it('removeKeyPrefix handles Unicode boundaries and the maximum code point', async () => {
    expect(keyPrefixUpperBound('ab')).toBe('ac');
    expect(keyPrefixUpperBound('\u{D7FF}')).toBe('\u{E000}');
    expect(keyPrefixUpperBound('\u{10FFFF}')).toBeNull();

    await setItem('s', '\u{D7FF}a', 'x');
    await setItem('s', '\u{E000}a', 'keep');
    await removeKeyPrefix('s', '\u{D7FF}');
    await expect(getItem('s', '\u{D7FF}a')).resolves.toBeNull();
    await expect(getItem('s', '\u{E000}a')).resolves.toBe('keep');

    await setItem('s', '\u{10FFFF}a', 'x');
    await setItem('s', '\u{10FFFF}', 'y');
    await setItem('s', '\u{FFFD}', 'keep');
    await setItem('s', '\u{1F600}a', 'astral');
    await removeKeyPrefix('s', '\u{10FFFF}');
    await expect(getItem('s', '\u{10FFFF}a')).resolves.toBeNull();
    await expect(getItem('s', '\u{10FFFF}')).resolves.toBeNull();
    await expect(getItem('s', '\u{FFFD}')).resolves.toBe('keep');
    await expect(getItem('s', '\u{1F600}a')).resolves.toBe('astral');
    await removeKeyPrefix('s', '\u{1F600}');
    await expect(getItem('s', '\u{1F600}a')).resolves.toBeNull();
    await expect(getItem('s', '\u{FFFD}')).resolves.toBe('keep');
  });

  it('evictOldestEntries validates scope and maxEntries before opening the database', async () => {
    await expect(evictOldestEntries('', 1)).rejects.toThrow(TypeError);
    await Promise.all(
      [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(invalid =>
        expect(evictOldestEntries('s', invalid)).rejects.toThrow(RangeError)
      )
    );
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
  });

  it('evictOldestEntries returns 0 from one count query when the scope is below or at cap', async () => {
    await setItem('s', 'a', 'x');
    sqlLog.length = 0;

    await expect(evictOldestEntries('s', 1)).resolves.toBe(0);
    await expect(evictOldestEntries('s', 5)).resolves.toBe(0);
    await expect(evictOldestEntries('missing', 0)).resolves.toBe(0);

    expect(sqlLog).toHaveLength(3);
    for (const statement of sqlLog) {
      expect(statement).toMatch(/^select count\(\*\) from "kv"/i);
      expect(statement).not.toMatch(/["`]updated_at/);
      expect(statement).not.toMatch(/^delete/i);
    }
    await expect(getItem('s', 'a')).resolves.toBe('x');
  });

  it('evictOldestEntries removes the oldest overflow rows in one statement and isolates scopes', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(500);
      await setItem('other', 'oldest', 'keep');
      clock.mockReturnValue(1000);
      await setItem('s', 'old', 'one');
      clock.mockReturnValue(2000);
      await setItem('s', 'middle', 'two');
      clock.mockReturnValue(3000);
      await setItem('s', 'new', 'three');
      sqlLog.length = 0;

      await expect(evictOldestEntries('s', 2)).resolves.toBe(1);

      expect(sqlLog).toHaveLength(2);
      expect(sqlLog[0]).toMatch(/^select count\(\*\) from "kv"/i);
      expect(sqlLog[1]).toMatch(/^delete from "kv"/i);
      expect(sqlLog[1]).toMatch(/order by updated_at asc limit/i);
      await expect(getItem('s', 'old')).resolves.toBeNull();
      await expect(getItem('s', 'middle')).resolves.toBe('two');
      await expect(getItem('s', 'new')).resolves.toBe('three');
      await expect(getItem('other', 'oldest')).resolves.toBe('keep');
    } finally {
      clock.mockRestore();
    }
  });

  it('evictOldestEntries deletes the whole scope directly when maxEntries is 0', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('other', 'a', 'keep');
    sqlLog.length = 0;

    await expect(evictOldestEntries('s', 0)).resolves.toBe(2);

    expect(sqlLog).toHaveLength(2);
    expect(sqlLog[0]).toMatch(/^select count\(\*\) from "kv"/i);
    expect(sqlLog[1]).toMatch(/^delete from "kv"/i);
    expect(sqlLog[1]).not.toMatch(/order by/i);
    await expect(getItem('s', 'a')).resolves.toBeNull();
    await expect(getItem('s', 'b')).resolves.toBeNull();
    await expect(getItem('other', 'a')).resolves.toBe('keep');
  });

  it('evictOldestEntriesByPrefix validates scope, prefix, and maxEntries before opening the database', async () => {
    await expect(evictOldestEntriesByPrefix('', 'p', 1)).rejects.toThrow(TypeError);
    await expect(evictOldestEntriesByPrefix('s', '', 1)).rejects.toThrow(TypeError);
    await expect(evictOldestEntriesByPrefix('s', 123 as unknown as string, 1)).rejects.toThrow(
      TypeError
    );
    await expect(evictOldestEntriesByPrefix('s', '\uD800', 1)).rejects.toThrow(TypeError);
    await expect(evictOldestEntriesByPrefix('s', '\uDC00', 1)).rejects.toThrow(TypeError);
    await expect(evictOldestEntriesByPrefix('s', 'a\uD83D', 1)).rejects.toThrow(TypeError);
    await Promise.all(
      [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(invalid =>
        expect(evictOldestEntriesByPrefix('s', 'p', invalid)).rejects.toThrow(RangeError)
      )
    );
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
  });

  it('evictOldestEntriesByPrefix counts only the prefix range and never writes at or below cap', async () => {
    await setItem('s', 'pending:a', 'x');
    await setItem('s', 'pending:b', 'y');
    await setItem('s', 'other:old', 'keep');
    await setItem('other', 'pending:a', 'keep');
    sqlLog.length = 0;

    await expect(evictOldestEntriesByPrefix('s', 'pending:', 2)).resolves.toBe(0);
    await expect(evictOldestEntriesByPrefix('s', 'pending:', 5)).resolves.toBe(0);
    await expect(evictOldestEntriesByPrefix('missing', 'pending:', 0)).resolves.toBe(0);

    expect(sqlLog).toHaveLength(3);
    const params = [
      ['s', 'pending:', 'pending;'],
      ['s', 'pending:', 'pending;'],
      ['missing', 'pending:', 'pending;'],
    ];
    for (const [index, statement] of sqlLog.entries()) {
      expect(statement).toMatch(/^select count\(\*\) from "kv"/i);
      expect(statement).toMatch(/k.*>=/i);
      expect(statement).not.toMatch(/updated_at/i);
      expect(statement).not.toMatch(/^delete/i);
      const plan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${statement}`)
        .all(...(params[index] ?? []))
        .map(row => String((row as { detail: unknown }).detail));
      expect(plan.some(line => line.includes('sqlite_autoindex_kv_1'))).toBe(true);
      expect(plan.some(line => line.includes('kv_scope_updated_at'))).toBe(false);
      expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);
    }
    await expect(getItem('s', 'pending:a')).resolves.toBe('x');
  });

  it('evictOldestEntriesByPrefix removes only oldest prefix keys in one delete and isolates siblings', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(500);
      await setItem('s', 'pending:b', 'oldest');
      clock.mockReturnValue(1000);
      await setItem('s', 'pending:c', 'oldest-too');
      await setItem('s', 'pending:a', 'tie');
      await setItem('s', 'pending-extra:a', 'keep');
      await setItem('s', 'other', 'keep');
      await setItem('other', 'pending:a', 'keep');
      sqlLog.length = 0;

      await expect(evictOldestEntriesByPrefix('s', 'pending:', 1)).resolves.toBe(2);

      expect(sqlLog).toHaveLength(2);
      expect(sqlLog[0]).toMatch(/^select count\(\*\) from "kv"/i);
      expect(sqlLog[1]).toMatch(/^delete from "kv"/i);
      expect(sqlLog[1]).toMatch(/order by \+updated_at asc, \+k asc limit/i);
      await expect(getItem('s', 'pending:b')).resolves.toBeNull();
      await expect(getItem('s', 'pending:a')).resolves.toBeNull();
      await expect(getItem('s', 'pending:c')).resolves.toBe('oldest-too');
      await expect(getItem('s', 'pending-extra:a')).resolves.toBe('keep');
      await expect(getItem('s', 'other')).resolves.toBe('keep');
      await expect(getItem('other', 'pending:a')).resolves.toBe('keep');

      const countPlan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${sqlLog[0]}`)
        .all('s', 'pending:', 'pending;')
        .map(row => String((row as { detail: unknown }).detail));
      expect(countPlan.some(line => line.includes('sqlite_autoindex_kv_1'))).toBe(true);
      expect(countPlan.some(line => line.includes('kv_scope_updated_at'))).toBe(false);

      const deletePlan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${sqlLog[1]}`)
        .all('s', 'pending:', 'pending;', 's', 'pending:', 'pending;', 2)
        .map(row => String((row as { detail: unknown }).detail));
      expect(deletePlan.some(line => line.includes('sqlite_autoindex_kv_1'))).toBe(true);
      expect(deletePlan.some(line => line.includes('kv_scope_updated_at'))).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('evictOldestEntriesByPrefix matches SQL wildcard characters literally', async () => {
    await setItem('s', 'a%:one', 'x');
    await setItem('s', 'a%:two', 'y');
    await setItem('s', 'ax:one', 'keep');
    await setItem('s', 'a_:one', 'z');
    await setItem('s', 'ay:one', 'keep');

    await expect(evictOldestEntriesByPrefix('s', 'a%:', 1)).resolves.toBe(1);
    await expect(getItem('s', 'ax:one')).resolves.toBe('keep');
    await expect(getItem('s', 'a_:one')).resolves.toBe('z');

    await expect(evictOldestEntriesByPrefix('s', 'a_:', 0)).resolves.toBe(1);
    await expect(getItem('s', 'a_:one')).resolves.toBeNull();
    await expect(getItem('s', 'ay:one')).resolves.toBe('keep');
  });

  it('evictOldestEntriesByPrefix handles Unicode boundaries and the maximum code point', async () => {
    await setItem('s', '\u{D7FF}a', 'x');
    await setItem('s', '\u{E000}a', 'keep');
    await expect(evictOldestEntriesByPrefix('s', '\u{D7FF}', 0)).resolves.toBe(1);
    await expect(getItem('s', '\u{D7FF}a')).resolves.toBeNull();
    await expect(getItem('s', '\u{E000}a')).resolves.toBe('keep');

    await setItem('s', '\u{10FFFF}a', 'x');
    await setItem('s', '\u{10FFFF}b', 'y');
    await setItem('s', '\u{FFFD}', 'keep');
    await expect(evictOldestEntriesByPrefix('s', '\u{10FFFF}', 1)).resolves.toBe(1);
    await expect(getItem('s', '\u{10FFFF}a')).resolves.toBeNull();
    await expect(getItem('s', '\u{10FFFF}b')).resolves.toBe('y');
    await expect(getItem('s', '\u{FFFD}')).resolves.toBe('keep');

    sqlLog.length = 0;
    await expect(evictOldestEntriesByPrefix('s', '\u{10FFFF}', 0)).resolves.toBe(1);
    expect(sqlLog).toHaveLength(2);
    expect(sqlLog[0]).toMatch(/^select count\(\*\) from "kv"/i);
    expect(sqlLog[1]).toMatch(/^delete from "kv"/i);
    expect(sqlLog[1]).not.toMatch(/order by/i);
    await expect(getItem('s', '\u{10FFFF}b')).resolves.toBeNull();
    await expect(getItem('s', '\u{FFFD}')).resolves.toBe('keep');
  });

  it('listEntries returns k and updatedAt without values', async () => {
    await setItem('s', 'oldest', 'a');
    await setItem('s', 'newest', 'b');
    const entries = await listEntries('s');
    expect(entries).toHaveLength(2);
    expect(Object.keys(entries[0] ?? {})).toEqual(['k', 'updatedAt']);
    expect(typeof entries[0]?.updatedAt).toBe('number');
  });

  it('listEntries orders entries oldest-first by updated_at', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'newer', 'b');
      vi.setSystemTime(2000);
      await setItem('s', 'older', 'a');
      const entries = await listEntries('s');
      expect(entries.map(entry => entry.k)).toEqual(['newer', 'older']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('listEntries returns an empty array for an absent scope', async () => {
    await expect(listEntries('nope')).resolves.toEqual([]);
  });

  it('listEntryValues pairs each key with its stored value oldest-first', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'older', 'a');
      vi.setSystemTime(2000);
      await setItem('s', 'newer', 'b');
      await setItem('other', 'elsewhere', 'c');

      const entries = await listEntryValues('s');

      expect(entries).toEqual([
        { k: 'older', v: 'a', updatedAt: 1000 },
        { k: 'newer', v: 'b', updatedAt: 2000 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('listEntryValues breaks equal updated_at ties by key', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'zeta', 'z');
      await setItem('s', 'alpha', 'a');

      const entries = await listEntryValues('s');

      expect(entries).toEqual([
        { k: 'alpha', v: 'a', updatedAt: 1000 },
        { k: 'zeta', v: 'z', updatedAt: 1000 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('listValues reads only the requested scope oldest-first with one statement', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(2000);
      await setItem('s', 'newer', 'new');
      clock.mockReturnValue(1000);
      await setItem('s', 'older', 'old');
      await setItem('other', 'older', 'private');
      sqlLog.length = 0;

      await expect(listValues('s')).resolves.toEqual(['old', 'new']);
      expect(sqlLog).toHaveLength(1);
      await expect(listValues('missing')).resolves.toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('listEntryValues reads only the requested scope with keys, values, and updatedAt in one statement', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(2000);
      await setItem('s', 'newer', 'new');
      clock.mockReturnValue(1000);
      await setItem('s', 'older', 'old');
      await setItem('other', 'older', 'private');
      sqlLog.length = 0;

      await expect(listEntryValues('s')).resolves.toEqual([
        { k: 'older', v: 'old', updatedAt: 1000 },
        { k: 'newer', v: 'new', updatedAt: 2000 },
      ]);
      expect(sqlLog).toHaveLength(1);
      await expect(listEntryValues('missing')).resolves.toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('setItems writes a batch in one statement, deduplicates last-write-wins, and upserts', async () => {
    await setItem('s', 'existing', 'old');
    sqlLog.length = 0;

    await setItems('s', [
      { k: 'a', value: 'x' },
      { k: 'b', value: 'y' },
      { k: 'a', value: 'z' },
      { k: 'existing', value: 'new' },
    ]);

    expect(sqlLog).toHaveLength(1);
    expect(sqlLog[0]).toMatch(/^insert into "kv"/i);
    expect(sqlLog[0]).toMatch(/on conflict/i);
    await expect(getItem('s', 'a')).resolves.toBe('z');
    await expect(getItem('s', 'b')).resolves.toBe('y');
    await expect(getItem('s', 'existing')).resolves.toBe('new');
  });

  it('setItems chunks batches below the bind-parameter limit', async () => {
    await setItem('s', 'seed', 'seed');
    // A full 200-row cache batch binds five parameters per row, so 200 rows
    // would be 1000 parameters; the chunk must split it into two statements.
    const items = Array.from({ length: 200 }, (_, index) => ({
      k: `k-${index}`,
      value: `v-${index}`,
    }));
    sqlLog.length = 0;

    await setItems('s', items);

    expect(sqlLog).toHaveLength(2);
    await expect(getItem('s', 'k-0')).resolves.toBe('v-0');
    await expect(getItem('s', 'k-198')).resolves.toBe('v-198');
    await expect(getItem('s', 'k-199')).resolves.toBe('v-199');
  });

  it('setItems and removeItems validate and return early for empty input', async () => {
    await setItem('s', 'a', 'x');
    sqlLog.length = 0;

    await setItems('s', []);
    await removeItems('s', []);

    expect(sqlLog).toHaveLength(0);
    await expect(getItem('s', 'a')).resolves.toBe('x');
  });

  it('removeItems removes a batch in one statement and leaves other scopes alone', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('s', 'c', 'z');
    await setItem('other', 'a', 'keep');
    sqlLog.length = 0;

    await removeItems('s', ['a', 'b', 'a']);

    expect(sqlLog).toHaveLength(1);
    expect(sqlLog[0]).toMatch(/^delete from "kv"/i);
    await expect(getItem('s', 'a')).resolves.toBeNull();
    await expect(getItem('s', 'b')).resolves.toBeNull();
    await expect(getItem('s', 'c')).resolves.toBe('z');
    await expect(getItem('other', 'a')).resolves.toBe('keep');
  });

  it('removeItems chunks large key lists', async () => {
    const keys = Array.from({ length: 501 }, (_, index) => `k-${index}`);
    await setItem('s', 'k-0', 'first');
    await setItem('s', 'k-500', 'last');
    sqlLog.length = 0;

    await removeItems('s', keys);

    expect(sqlLog).toHaveLength(2);
    await expect(getItem('s', 'k-0')).resolves.toBeNull();
    await expect(getItem('s', 'k-500')).resolves.toBeNull();
  });

  it('countEntries counts one scope from the covering index without sorting', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('other', 'a', 'z');
    sqlLog.length = 0;

    await expect(countEntries('s')).resolves.toBe(2);
    await expect(countEntries('missing')).resolves.toBe(0);

    expect(sqlLog).toHaveLength(2);
    for (const [index, statement] of sqlLog.entries()) {
      expect(statement).toMatch(/^select count\(\*\) from "kv"/i);
      const params: SQLInputValue[] = [index === 0 ? 's' : 'missing'];
      const plan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${statement}`)
        .all(...params)
        .map(row => String((row as { detail: unknown }).detail));
      expect(plan.some(line => line.includes('kv_scope_updated_at'))).toBe(true);
      expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);
    }
    await expect(countEntries('')).rejects.toThrow(TypeError);
  });

  it('listOldestKeys returns bounded oldest keys from the covering index without sorting', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'oldest', 'a');
      vi.setSystemTime(2000);
      await setItem('s', 'middle', 'b');
      vi.setSystemTime(3000);
      await setItem('s', 'newest', 'c');
      await setItem('other', 'elsewhere', 'd');
      sqlLog.length = 0;

      await expect(listOldestKeys('s', 2)).resolves.toEqual([
        { k: 'oldest', updatedAt: 1000 },
        { k: 'middle', updatedAt: 2000 },
      ]);

      expect(sqlLog).toHaveLength(1);
      const plan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${sqlLog[0]}`)
        .all('s', 2)
        .map(row => String((row as { detail: unknown }).detail));
      expect(plan.some(line => line.includes('kv_scope_updated_at'))).toBe(true);
      expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await expect(listOldestKeys('s', 0)).resolves.toEqual([]);
    await expect(listOldestKeys('', 1)).rejects.toThrow(TypeError);
    await expect(listOldestKeys('s', -1)).rejects.toThrow(RangeError);
    await expect(listOldestKeys('s', 1.5)).rejects.toThrow(RangeError);
  });

  it('listEntries uses the covering index without a temporary sort', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    sqlLog.length = 0;

    await listEntries('s');

    expect(sqlLog).toHaveLength(1);
    const plan = currentHandle()
      .prepare(`EXPLAIN QUERY PLAN ${sqlLog[0]}`)
      .all('s')
      .map(row => String((row as { detail: unknown }).detail));
    expect(plan.some(line => line.includes('kv_scope_updated_at'))).toBe(true);
    expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);
  });

  it('evictOldestEntries uses the covering index without a temporary sort', async () => {
    await setItem('s', 'a', 'x');
    await setItem('s', 'b', 'y');
    await setItem('s', 'c', 'z');
    sqlLog.length = 0;

    await expect(evictOldestEntries('s', 2)).resolves.toBe(1);

    expect(sqlLog).toHaveLength(2);
    for (const [index, statement] of sqlLog.entries()) {
      const plan = currentHandle()
        .prepare(`EXPLAIN QUERY PLAN ${statement}`)
        .all(...(index === 0 ? ['s'] : ['s', 's', 1]))
        .map(row => String((row as { detail: unknown }).detail));
      expect(plan.some(line => line.includes('kv_scope_updated_at'))).toBe(true);
      expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);
    }
  });

  it('listBlankStringCandidates uses the partial index, cursor seek, and excludes non-candidates', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('draft:s', 'empty', '""');
      vi.setSystemTime(1100);
      await setItem('draft:s', 'spaces', JSON.stringify('  \t\n '));
      vi.setSystemTime(1200);
      await setItem('draft:s', 'escaped', String.raw`"\n\t"`);
      vi.setSystemTime(1300);
      await setItem('draft:s', 'invisible', JSON.stringify('\u200B\u0301'));
      vi.setSystemTime(1400);
      await setItem('draft:s', 'visible', '"hello"');
      vi.setSystemTime(1500);
      await setItem('draft:s', 'structured', '{"title":""}');
      vi.setSystemTime(1600);
      await setItem('draft:s', 'corrupt', 'not-json{{{');
      vi.setSystemTime(1700);
      await setItem('draft:s', 'visible-non-ascii', '"é"');
      vi.setSystemTime(1800);
      await setItem('draft:s', 'known-blank', JSON.stringify('   '), {
        hasVisibleText: false,
      });
      vi.setSystemTime(1900);
      await setItem('draft:s', 'known-visible', '"é"', { hasVisibleText: true });

      await expect(listBlankStringCandidates('draft:s', null, 2)).resolves.toEqual([
        { k: 'empty', v: '""', updatedAt: 1000, hasVisibleText: null },
        { k: 'spaces', v: JSON.stringify('  \t\n '), updatedAt: 1100, hasVisibleText: null },
      ]);
      const after = { k: 'spaces', updatedAt: 1100 };
      await expect(listBlankStringCandidates('draft:s', after, 2)).resolves.toEqual([
        { k: 'escaped', v: String.raw`"\n\t"`, updatedAt: 1200, hasVisibleText: null },
        {
          k: 'invisible',
          v: JSON.stringify('\u200B\u0301'),
          updatedAt: 1300,
          hasVisibleText: null,
        },
      ]);
      const afterInvisible = { k: 'invisible', updatedAt: 1300 };
      await expect(listBlankStringCandidates('draft:s', afterInvisible, 2)).resolves.toEqual([
        { k: 'visible-non-ascii', v: '"é"', updatedAt: 1700, hasVisibleText: null },
        { k: 'known-blank', v: '', updatedAt: 1800, hasVisibleText: false },
      ]);
      await expect(
        listBlankStringCandidates('draft:s', { k: 'known-blank', updatedAt: 1800 }, 2)
      ).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }

    sqlLog.length = 0;
    await listBlankStringCandidates('draft:s', { k: 'spaces', updatedAt: 1100 }, 2);
    expect(sqlLog).toHaveLength(1);
    const plan = currentHandle()
      .prepare(`EXPLAIN QUERY PLAN ${sqlLog[0]}`)
      .all('draft:s', 1100, 'spaces', 2)
      .map(row => String((row as { detail: unknown }).detail));
    expect(plan.some(line => line.includes('kv_scope_draft_blank_candidate_updated_at_v2'))).toBe(
      true
    );
    expect(plan.some(line => line.includes('(updated_at,k)>(?,?)'))).toBe(true);
    expect(plan.some(line => line.includes('TEMP B-TREE'))).toBe(false);

    await expect(listBlankStringCandidates('draft:s', null, 0)).resolves.toEqual([]);
    await expect(listBlankStringCandidates('', null, 1)).rejects.toThrow(TypeError);
    await expect(listBlankStringCandidates('draft:s', null, -1)).rejects.toThrow(RangeError);
    await expect(listBlankStringCandidates('draft:s', null, 1.5)).rejects.toThrow(RangeError);
  });

  it('listBlankStringCandidates returns [] for non-draft scopes without opening the database', async () => {
    await expect(listBlankStringCandidates('s', null, 10)).resolves.toEqual([]);
    await expect(listBlankStringCandidates('cache:u1:items', null, 10)).resolves.toEqual([]);
    await expect(listBlankStringCandidates('DRAFT:u1', null, 10)).resolves.toEqual([]);
    expect(SQLite.openDatabaseSync).not.toHaveBeenCalled();
    await expect(listBlankStringCandidates('', null, 1)).rejects.toThrow(TypeError);
    await expect(listBlankStringCandidates('s', null, -1)).rejects.toThrow(RangeError);
  });

  it('creates the blank-candidate partial index with a case-sensitive draft guard', async () => {
    await setItem('draft:s', 'draft-empty', '""');
    await setItem('draft:s', 'written-blank', '""', { hasVisibleText: false });
    await setItem('draft:s', 'written-visible', '"é"', { hasVisibleText: true });
    await setItem('s', 'plain-empty', '""');
    await setItem('DRAFT:s', 'upper-empty', '""');
    const index = currentHandle()
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get('kv_scope_draft_blank_candidate_updated_at_v2') as { sql: string };
    expect(index.sql).toContain("GLOB 'draft:*'");
    expect(index.sql).toContain('has_visible_text');
    expect(index.sql).toContain('json_valid');
    for (const legacyIndex of [
      'kv_scope_blank_candidate_updated_at',
      'kv_scope_draft_blank_candidate_updated_at',
    ]) {
      expect(
        currentHandle()
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get(legacyIndex)
      ).toBeUndefined();
    }
    await expect(listBlankStringCandidates('s', null, 10)).resolves.toEqual([]);
    await expect(listBlankStringCandidates('DRAFT:s', null, 10)).resolves.toEqual([]);
    const candidates = await listBlankStringCandidates('draft:s', null, 10);
    expect(candidates).toEqual([
      { k: 'draft-empty', v: '""', updatedAt: expect.any(Number), hasVisibleText: null },
      { k: 'written-blank', v: '', updatedAt: expect.any(Number), hasVisibleText: false },
    ]);
  });

  it('resets stale visibility flags when overwrites omit metadata', async () => {
    await setItem('draft:s', 'visible', JSON.stringify('é'), { hasVisibleText: true });
    await setItem('draft:s', 'blank', '""', { hasVisibleText: false });
    await expect(listBlankStringCandidates('draft:s', null, 10)).resolves.toEqual([
      { k: 'blank', v: '', updatedAt: expect.any(Number), hasVisibleText: false },
    ]);

    await setItem('draft:s', 'blank', '""');
    await setItem('draft:s', 'visible', JSON.stringify('é'));
    const afterOmitted = await listBlankStringCandidates('draft:s', null, 10);
    expect(afterOmitted).toEqual([
      { k: 'blank', v: '""', updatedAt: expect.any(Number), hasVisibleText: null },
      { k: 'visible', v: JSON.stringify('é'), updatedAt: expect.any(Number), hasVisibleText: null },
    ]);

    await setItem('draft:s', 'batch-flag', '""', { hasVisibleText: false });
    await setItem('draft:s', 'batch-visible', JSON.stringify('é'), { hasVisibleText: true });
    await setItems('draft:s', [
      { k: 'batch-flag', value: '""' },
      { k: 'batch-visible', value: JSON.stringify('é') },
    ]);
    const afterBatch = await listBlankStringCandidates('draft:s', null, 10);
    expect(afterBatch.find(entry => entry.k === 'batch-flag')).toEqual({
      k: 'batch-flag',
      v: '""',
      updatedAt: expect.any(Number),
      hasVisibleText: null,
    });
    expect(afterBatch.find(entry => entry.k === 'batch-visible')).toEqual({
      k: 'batch-visible',
      v: JSON.stringify('é'),
      updatedAt: expect.any(Number),
      hasVisibleText: null,
    });
  });

  it('open adds the visibility column and index while dropping superseded indexes', async () => {
    const bundle = drizzleMigrations as unknown as {
      journal: { entries: { idx: number; tag: string; when: number }[] };
      migrations: Record<string, string>;
    };
    // Apply the shipped migrations that were present when the runtime
    // visibility upgrade was introduced, then let open run any later ones.
    const preVisibilityMigration = 8;
    for (const entry of bundle.journal.entries.filter(item => item.idx <= preVisibilityMigration)) {
      const sql = bundle.migrations[`m${String(entry.idx).padStart(4, '0')}`];
      if (!sql) {
        throw new Error(`Missing migration: ${entry.tag}`);
      }
      for (const statement of sql.split('--> statement-breakpoint')) {
        if (statement.trim().length > 0) {
          currentHandle().exec(statement);
        }
      }
    }
    const columnsBefore = currentHandle().prepare('PRAGMA table_info(kv)').all();
    expect(columnsBefore.some(column => column.name === 'has_visible_text')).toBe(false);
    currentHandle().exec(
      `CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at numeric
      );
      insert into "__drizzle_migrations" (hash, created_at) values ('legacy', 1798243200000);
      insert into kv (scope, k, v, updated_at) values
        ('draft:s', 'draft-empty', '""', 1000),
        ('draft:s', 'draft-visible-non-ascii', '"é"', 1001),
        ('s', 'plain-empty', '""', 1002);`
    );
    expect(
      currentHandle()
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get('kv_scope_draft_blank_candidate_updated_at')
    ).toBeDefined();

    await setItem('draft:s', 'written-blank', '""', { hasVisibleText: false });
    await setItem('draft:s', 'written-visible', '"é"', { hasVisibleText: true });

    const columnsAfter = currentHandle().prepare('PRAGMA table_info(kv)').all();
    expect(columnsAfter.some(column => column.name === 'has_visible_text')).toBe(true);
    for (const superseded of [
      'kv_scope_blank_candidate_updated_at',
      'kv_scope_draft_blank_candidate_updated_at',
    ]) {
      expect(
        currentHandle()
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get(superseded)
      ).toBeUndefined();
    }
    const index = currentHandle()
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get('kv_scope_draft_blank_candidate_updated_at_v2') as { sql: string };
    expect(index.sql).toContain('has_visible_text');
    expect(index.sql).toContain("GLOB 'draft:*'");
    await expect(listBlankStringCandidates('draft:s', null, 10)).resolves.toEqual([
      { k: 'draft-empty', v: '""', updatedAt: 1000, hasVisibleText: null },
      { k: 'draft-visible-non-ascii', v: '"é"', updatedAt: 1001, hasVisibleText: null },
      { k: 'written-blank', v: '', updatedAt: expect.any(Number), hasVisibleText: false },
    ]);
  });

  it('listEntryValues orders entries sharing an updated_at by key', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await setItem('s', 'b', 'second');
      await setItem('s', 'a', 'first');

      await expect(listEntryValues('s')).resolves.toEqual([
        { k: 'a', v: 'first', updatedAt: 1000 },
        { k: 'b', v: 'second', updatedAt: 1000 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
