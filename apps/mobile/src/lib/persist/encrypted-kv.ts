/* eslint-disable max-lines -- one encrypted store: the key, the open recovery, and every kv query share one module-level open */
import * as Sentry from '@sentry/react-native';
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
// The `drizzle-orm/expo-sqlite` barrel also pulls in `useLiveQuery`, which
// imports expo-sqlite for change listeners this store never uses; the driver
// subpath is the same `drizzle()` without that.
import { drizzle } from 'drizzle-orm/expo-sqlite/driver';
import { migrate } from 'drizzle-orm/expo-sqlite/migrator';
import * as Crypto from 'expo-crypto';
import * as SecureStore from '@/lib/auth/secure-store';
import {
  deleteStoredValueSafe,
  readStoredValueSafe,
  writeStoredValueSafe,
} from '@/lib/auth/secure-store-value';
import * as SQLite from 'expo-sqlite';
import migrations from '../../../drizzle/migrations';
import { readStoredValueWithRetry } from '@/lib/auth/secure-store-read';
import {
  isProtectedDataAvailable,
  ProtectedDataUnavailableError,
  whenProtectedDataAvailable,
} from '@/lib/protected-data';
import {
  PERSIST_DB_KEY,
  PERSIST_MIGRATION_FAILURES_KEY,
  PERSIST_RESET_NOTICE_KEY,
} from '@/lib/storage-keys';
import { enableForeignKeys } from './foreign-keys';
import { kv } from './schema';

/**
 * Encrypted key-value store over one SQLCipher database (DEC-01).
 *
 * One database `kilo-persist.db`, keyed by a 32-byte random hex key held in
 * SecureStore. All plaintext lives only inside the encrypted database file;
 * no unencrypted store is created.
 *
 * Connection setup stays on the raw synchronous expo-sqlite handle: the
 * SQLCipher probe, `PRAGMA key`, and the busy-timeout and journal-mode
 * pragmas must all run before anything reads the schema, and Drizzle would
 * prepare a statement that itself reads it. Once the connection is keyed, the
 * table lives in `./schema.ts`, the `drizzle/` migrations are generated from
 * it, and this module's queries go through Drizzle. Drizzle's expo driver
 * wraps the *synchronous* handle, so the statements themselves block the JS
 * thread; the exported API stays async because opening and keying do not.
 *
 * Opening is single-flight: one module-level open promise, awaited by every
 * caller. A wrong key or a corrupt file fails the `sqlite_master` probe. That
 * failure is recovered by closing, deleting the database, generating a fresh
 * key, and reopening. The reset is reported to Sentry and startup is never
 * blocked. The unreadable file is the trigger. It also holds the durable
 * chats table and the harness SDK's conversation tables, which are lost with
 * it. A failed migration is different. The file opened and keyed correctly,
 * so the failure is reported under the migration operation and rethrown
 * without deleting anything — unless the rejection carries a corruption
 * signal, which means the file is unreadable after all, and the same
 * delete-and-recreate recovery runs. A streak of counted migration failures
 * is the bounded exception: once such a failure has repeated on this many
 * consecutive launches (`MIGRATION_FAILURE_RESET_THRESHOLD`, counted in
 * SecureStore beside the key), the open falls back to the same
 * delete-and-recreate recovery — a wedge would leave the store, and with it
 * the chats and conversation tables, unusable on every later launch.
 * Corruption resets immediately. A lock and an engine limit never spend a
 * count, because deleting the file cannot lift either. A migration that
 * succeeds clears the count. A busy or locked failure is the third case. A
 * lock is evidence about another connection, not about the file, so it is
 * reported under the open operation and rethrown with the file and the key
 * intact — including a lock or an engine limit that surfaces inside the
 * migration, which is reported there under the open operation instead of the
 * migration one. The memo is dropped for both, so the next caller retries
 * the open once the lock clears or the limit lifts; a monotonic cooldown
 * bounds the retries after the first one, and a clean open or a locked
 * device ends the episode and its cooldown.
 */

const DATABASE_NAME = 'kilo-persist.db';
const KEY_BYTE_COUNT = 32;

// How long a statement waits for another connection's lock before it fails
// with SQLITE_BUSY. Without it, SQLite's default rollback-journal behaviour
// fails a synchronous write the moment a lock is held, which is the reported
// `database is locked` rejection (KILO-APP-7K / KILO-APP-5J / KILO-APP-5H).
const BUSY_TIMEOUT_MS = 5000;

// SQLCipher key format: exactly 64 lowercase hex chars (32 bytes). A stored
// key that does not match is treated as tampered: it must never reach PRAGMA
// interpolation, and the open is routed into delete-and-recreate recovery.
const DB_KEY_PATTERN = /^[0-9a-f]{64}$/;

export function isValidDbKey(key: string): boolean {
  return DB_KEY_PATTERN.test(key);
}

type KVDatabase = ReturnType<typeof drizzle>;

/** One entry of {@link listEntries}; values are intentionally not returned. */
export type KVPair = {
  k: string;
  updatedAt: number;
};

/** One entry that carries its stored value, such as a blank-draft candidate. */
export type KVValuePair = {
  k: string;
  v: string;
  updatedAt: number;
  /** Write-time blank-text classification; absent/null for legacy rows. */
  hasVisibleText?: boolean | null;
};

// The empty check is load-bearing, not a type duplicate: an empty scope
// silently widens `clearScopePrefix` to every scope in the database.
export function validateScope(scope: string): void {
  if (scope.length === 0) {
    throw new TypeError('encrypted-kv: scope must be a non-empty string');
  }
}

export function validateItemKey(scope: string, k: string): void {
  validateScope(scope);
  if (k.length === 0) {
    throw new TypeError('encrypted-kv: key must be a non-empty string');
  }
}

function validateValue(v: string): void {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- runtime guard against a non-string call from an untyped JS caller
  if (typeof v !== 'string') {
    throw new TypeError('encrypted-kv: value must be a string');
  }
}

function validateLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError('encrypted-kv: limit must be a non-negative integer');
  }
}

async function generateHexKey(): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(KEY_BYTE_COUNT);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

async function readOrCreateKey(): Promise<string> {
  // A transient keychain rejection must not be read as "no key": retrying it
  // keeps one rejection from failing the open, which is memoized for the rest
  // of the process.
  const existing = await readStoredValueWithRetry(PERSIST_DB_KEY);
  if (existing) {
    return existing;
  }
  const key = await generateHexKey();
  await SecureStore.setItemAsync(PERSIST_DB_KEY, key);
  return key;
}

async function generateAndStoreKey(): Promise<string> {
  const key = await generateHexKey();
  await SecureStore.setItemAsync(PERSIST_DB_KEY, key);
  return key;
}

// The bounded escape hatch for a store that fails to open launch after
// launch: a buggy shipped migration, a downgrade to a build whose code cannot
// apply the file's newer schema, or another failing migration that repeats.
// Only that class counts. A lock is transient evidence about another
// connection, and an engine limit (a full disk, a read-only file, a denied
// permission) says nothing about the file's contents: deleting the file cannot
// lift either, and the recreated file meets the same limit after the chats and
// conversation tables are already gone. After this many counted failures the
// open falls back to the same delete-and-recreate recovery a failed probe runs:
// a bounded, reported loss instead of a wedge that leaves drafts, the chats
// table and the conversation tables unreachable. The count lives beside the key
// in SecureStore, not in the failing database.
const MIGRATION_FAILURE_RESET_THRESHOLD = 3;

/** Counts one consecutive migration failure in SecureStore; a failed read or write leaves the count untouched. Returns the new consecutive count. */
async function recordMigrationFailure(): Promise<number> {
  const next = (await readMigrationFailureCount()) + 1;
  await writeStoredValueSafe(PERSIST_MIGRATION_FAILURES_KEY, String(next));
  return next;
}

/** Reads the consecutive migration-failure count; a failed or unparseable read counts as zero. */
async function readMigrationFailureCount(): Promise<number> {
  const stored = await readStoredValueSafe(PERSIST_MIGRATION_FAILURES_KEY);
  const current = Number.parseInt(stored ?? '0', 10);
  return Number.isNaN(current) ? 0 : current;
}

/** Clears the consecutive migration-failure count after a successful migration. */
async function clearMigrationFailureCount(): Promise<void> {
  // `deleteStoredValueSafe` is the total delete; a failed clear must not fail
  // the successful open it rides on.
  await deleteStoredValueSafe(PERSIST_MIGRATION_FAILURES_KEY);
}

/**
 * Thrown when the native build has no SQLCipher. Distinct from every other
 * open failure because delete-and-recreate cannot fix it: only a native
 * rebuild can.
 */
export class MissingSQLCipherError extends Error {
  constructor() {
    super('encrypted-kv: the native build has no SQLCipher; refusing to open a plaintext database');
    this.name = 'MissingSQLCipherError';
  }
}

/**
 * Proves SQLCipher is linked into the build before any key is set.
 *
 * Plain SQLite ignores an unrecognized pragma without an error, so a
 * successful `PRAGMA key` proves nothing: on a build without SQLCipher the
 * file would open in plaintext and still pass the `sqlite_master` probe.
 * `PRAGMA cipher_version` returns a row only when SQLCipher is present.
 */
function assertSQLCipher(client: SQLite.SQLiteDatabase): void {
  const row = client.getFirstSync<{ cipher_version?: string }>('PRAGMA cipher_version');
  if (!row?.cipher_version) {
    throw new MissingSQLCipherError();
  }
}

/**
 * Open failures whose native handle could not be closed. Delete-and-recreate
 * must not run over such a handle, so recovery reports the cause and rethrows
 * it instead of opening a second connection to the same file. The error
 * identity is the signal, so no wrapper type is needed.
 */
const unclosedOpenErrors = new WeakSet<Error>();

/** Closes the native handle, best-effort. The return value is load-bearing: a
 * handle that did not close must not be replaced by a second connection to the
 * same file, because that is the `old connection still open` shape behind the
 * reported `database is locked` rejection. */
async function closeQuietly(client: SQLite.SQLiteDatabase): Promise<boolean> {
  try {
    await client.closeAsync();
    return true;
  } catch {
    // Close is best-effort here; the caller decides whether it can proceed.
    return false;
  }
}

/**
 * Configures the single connection to wait out a lock and to prefer WAL. Both
 * pragmas must run after `PRAGMA key` and before any statement reads the
 * schema, so a concurrent writer waits instead of failing immediately.
 *
 * WAL is a preference, not a precondition. Some engines and files refuse the
 * switch (a held lock, a read-only file, a build without WAL), and a refusal
 * says nothing about whether the database works: the row reports the mode the
 * connection is in after the request, and any supported mode is usable. An
 * open that failed here would be read as a corrupt file, so the store would be
 * deleted and recreated on every launch, losing its cache and drafts. The
 * `sqlite_master` probe that follows is the real usability test.
 */
function configureConnection(client: SQLite.SQLiteDatabase): void {
  client.execSync(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  let journalMode = 'unknown';
  let pragmaFailed = false;
  try {
    const row = client.getFirstSync<{ journal_mode?: string }>('PRAGMA journal_mode = WAL');
    journalMode = row?.journal_mode?.toLowerCase() ?? journalMode;
  } catch {
    // Rejected by the engine (for example SQLITE_BUSY). The connection keeps
    // the mode it already had; nothing about the store is decided here.
    pragmaFailed = true;
  }
  if (!pragmaFailed && journalMode === 'wal') {
    return;
  }
  // A breadcrumb, not an event: it rides on the next captured event, so a
  // device that never reaches WAL does not file an issue on every launch.
  Sentry.addBreadcrumb({
    category: 'encrypted-kv',
    level: 'warning',
    message: pragmaFailed
      ? 'PRAGMA journal_mode = WAL was rejected'
      : 'journal_mode did not switch to WAL',
    data: { journal_mode: journalMode },
  });
}

async function openWithKey(key: string): Promise<KVDatabase> {
  if (!isValidDbKey(key)) {
    // A malformed or tampered key never reaches PRAGMA interpolation; the
    // thrown error routes the open into delete-and-recreate recovery.
    throw new TypeError('encrypted-kv: database key must be 64 lowercase hex characters');
  }
  // Connection setup, not a query, so it stays on the raw handle: SQLCipher
  // needs the key before the database header and the schema can be read, and
  // Drizzle would prepare the statement, which itself can read the schema and
  // fail with SQLITE_NOTADB on a real encrypted file. `PRAGMA cipher_version`
  // stays ahead of the key because it reads a compile-time constant and
  // touches no page, so no key is ever set on an unencrypted handle.
  const client = SQLite.openDatabaseSync(DATABASE_NAME);
  try {
    assertSQLCipher(client);
    client.execSync(`PRAGMA key = "x'${key}'"`);
    configureConnection(client);
    return drizzle(client);
  } catch (error) {
    // The setup failed after the handle opened. Close it before rethrowing so
    // the delete-and-recreate recovery never runs with an open handle. If the
    // handle will not close, mark the error: recovery must not replace it.
    if (!(await closeQuietly(client)) && error instanceof Error) {
      unclosedOpenErrors.add(error);
    }
    throw error;
  }
}

// A failed migration is tagged with this message before it leaves
// `migrateSchema`. The open catch reads the tag: a migration failed on a file
// that opened and keyed correctly, which delete-and-recreate must not touch —
// it would discard a readable file the migration itself did not damage. A
// class would trip the file's one-class lint rule, so the tag travels on a
// plain Error.
const MIGRATION_FAILURE_MESSAGE = 'encrypted-kv: schema migration failed on a keyed database';

// Damage in a non-first page passes the `sqlite_master` count and surfaces
// inside `migrate()` instead. These engine messages mean the file itself is
// unreadable, so the open routes them into the same delete-and-recreate
// recovery as a failed probe. Every other migrate rejection is a migration
// failure, a lock, or an engine limit on a readable file and keeps the file.
const CORRUPTION_SIGNALS = [
  'SQLITE_CORRUPT',
  'SQLITE_NOTADB',
  'file is not a database',
  'database disk image is malformed',
];

// A lock is transient evidence about another connection, not about the file.
// The engine reports it from the `sqlite_master` probe and from `PRAGMA key`
// alike, and neither says anything about the key or the file's contents, so
// the open must not read them as an unreadable file.
const BUSY_SIGNALS = [
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'database is locked',
  'database table is locked',
];

// An engine limit is neither about the key nor about the file's contents: the
// disk is full, the file is read-only, a permission is denied, or the path
// cannot be opened. Deleting and recreating cannot lift it — the recreated file
// meets the same limit while the stored chats and conversation tables are
// already gone — so it never spends one of the bounded recovery attempts and
// never deletes the file. A lock is the other such case (`BUSY_SIGNALS`). A
// plain `disk I/O error` is deliberately absent: the engine reports an
// unreadable page the same way, so it keeps counting toward the bounded
// recovery instead.
const ENVIRONMENT_SIGNALS = [
  'SQLITE_FULL',
  'database or disk is full',
  'SQLITE_READONLY',
  'attempt to write a readonly database',
  'SQLITE_PERM',
  'access permission denied',
  'SQLITE_CANTOPEN',
  'unable to open database file',
];

// Every check walks the `cause` chain: Drizzle wraps a failed statement in its
// own error and keeps the engine error in `cause`, so a signal can sit one level
// down.
function carriesSignal(error: unknown, signals: readonly string[]): boolean {
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    // A fresh binding keeps the `instanceof` narrowing that the loop's own
    // reassignment of `current` drops.
    const candidate = current;
    if (signals.some(signal => candidate.message.includes(signal))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function isCorruptionSignal(error: unknown): boolean {
  return carriesSignal(error, CORRUPTION_SIGNALS);
}

function isBusySignal(error: unknown): boolean {
  return carriesSignal(error, BUSY_SIGNALS);
}

function isEnvironmentSignal(error: unknown): boolean {
  return carriesSignal(error, ENVIRONMENT_SIGNALS);
}

/**
 * Whether a store failure is a device storage limit (full disk, read-only
 * file, denied permission, unopenable path) rather than a defect. Callers
 * that report per-operation failures (drafts) demote these to a breadcrumb:
 * the limit repeats on every retry until space frees, so filing an event per
 * attempt is a write storm naming no new defect. The open/recovery path keeps
 * using {@link isEnvironmentSignal} directly with the same signals.
 */
export function isStorageEnvironmentError(error: unknown): boolean {
  return isEnvironmentSignal(error);
}

function probeSchema(db: KVDatabase): void {
  // A wrong key or a corrupt file makes this throw (DEC-01 step 3).
  db.get(sql`SELECT count(*) FROM sqlite_master`);
}

async function migrateSchema(db: KVDatabase): Promise<void> {
  // Drizzle owns the schema; a recreated (deleted) file has no
  // `__drizzle_migrations` table, so the migrations run again on it. Every
  // rejection is tagged below, and the open classifies the tagged cause.
  try {
    await migrate(db, migrations);
    // Add the write-time visibility flag in place so generated migrations stay
    // index-only, then add the guarded draft-only blank-candidate index under a
    // new name and drop the superseded indexes so upgraded installs stop paying
    // their JSON validation cost on every write.
    const visibilityColumn = db.get<{ name: string } | undefined>(
      sql`SELECT name FROM pragma_table_info('kv') WHERE name = 'has_visible_text'`
    );
    if (!visibilityColumn) {
      db.run(sql`ALTER TABLE \`kv\` ADD \`has_visible_text\` integer`);
    }
    db.run(
      sql`CREATE INDEX IF NOT EXISTS \`kv_scope_draft_blank_candidate_updated_at_v2\` ON \`kv\` (\`scope\`,\`updated_at\`,\`k\`) WHERE (CASE WHEN \`scope\` GLOB 'draft:*' THEN (CASE WHEN \`has_visible_text\` IS NULL THEN (CASE WHEN json_valid(\`v\`) THEN json_type(\`v\`) = 'text' AND json_extract(\`v\`, '$') NOT GLOB '*[!-~]*' ELSE 0 END) ELSE \`has_visible_text\` = 0 END) ELSE 0 END)`
    );
    db.run(sql`DROP INDEX IF EXISTS \`kv_scope_blank_candidate_updated_at\``);
    db.run(sql`DROP INDEX IF EXISTS \`kv_scope_draft_blank_candidate_updated_at\``);
  } catch (error) {
    // Tag every rejection, including a non-Error throw: the open must route
    // each one through the migration branch, never into the destructive reset.
    throw new Error(MIGRATION_FAILURE_MESSAGE, { cause: error });
  }
  // After the migrator, for the reason `enableForeignKeys` records.
  enableForeignKeys(db.$client);
}

/**
 * Reports an open failure that could not be recovered, because the previous
 * handle is still open, then rethrows the original error.
 */
function reportAbortedReset(cause: unknown): never {
  Sentry.captureException(cause, {
    level: 'error',
    tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
  });
  throw cause;
}

/**
 * Closes the handle, reports a failure that leaves the file intact under the
 * open operation, and rethrows the cause. A lock and an engine limit both say
 * nothing about the key or the file's contents. A handle that will not close is
 * a leaked connection, which the relaunch clears; the failure itself is still
 * the reported one.
 */
async function reportTransientOpenFailure(
  db: KVDatabase | undefined,
  cause: unknown
): Promise<never> {
  if (db) {
    await closeQuietly(db.$client);
  }
  Sentry.captureException(cause, {
    level: 'warning',
    tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
  });
  throw cause;
}

/**
 * Closes the handle, reports a kept-file migration failure under the
 * migration operation, and rethrows the cause.
 */
async function keepDatabaseAndRethrow(db: KVDatabase | undefined, cause: unknown): Promise<never> {
  if (db) {
    await closeQuietly(db.$client);
  }
  Sentry.captureException(cause, {
    level: 'error',
    tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'migration' },
  });
  throw cause;
}

/**
 * Writes the marker the chat list reads as the reset notice.
 *
 * The marker follows the delete: only a file that was actually removed may be
 * reported, so this runs after `deleteDatabaseAsync` resolves. A marker that
 * did not land leaves the data deleted with no explanation and no record, so
 * the refusal is reported here. `writeStoredValueSafe` reports a rejected
 * write itself, but answers `false` silently while the keychain is closed, and
 * the delete above can land in exactly that window.
 */
async function markResetNotice(): Promise<void> {
  if (await writeStoredValueSafe(PERSIST_RESET_NOTICE_KEY, '1')) {
    return;
  }
  Sentry.captureException(new Error('reset notice marker not written'), {
    level: 'warning',
    tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset-notice-marker' },
  });
}

async function openEncryptedDatabase(): Promise<KVDatabase> {
  const key = await readOrCreateKey();
  let db: KVDatabase | undefined = undefined;
  try {
    db = await openWithKey(key);
    // The probe throws synchronously, before any await can interleave.
    probeSchema(db);
    await migrateSchema(db);
    // A file that migrates cleanly breaks any earlier failure streak: the
    // next failed launch counts as the first, not the fourth.
    await clearMigrationFailureCount();
    return db;
  } catch (openError) {
    // The device locked during the open, so the failure says nothing about the
    // key or the file. Never delete the database for it.
    if (!isProtectedDataAvailable()) {
      if (db) {
        await closeQuietly(db.$client);
      }
      throw new ProtectedDataUnavailableError();
    }
    if (openError instanceof MissingSQLCipherError) {
      // Deleting and recreating cannot add SQLCipher to the build, and the
      // existing file may hold the user's drafts. Fail loud, touch nothing.
      Sentry.captureException(openError, {
        level: 'error',
        tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'open' },
        fingerprint: ['encrypted-kv-missing-sqlcipher'],
      });
      throw openError;
    }
    // The file opened and keyed correctly, so the migration failed there. A
    // corruption signal means the file is unreadable after all: route it into
    // the delete-and-recreate recovery below, like a failed probe. A lock and
    // an engine limit are reported and rethrown with the file intact. Any
    // other rejection is a migration failure on a readable file — it is
    // counted, and only a streak reaching the threshold routes it into the
    // delete-and-recreate recovery, because deleting the file would lose the
    // chats and conversation tables the failure never touched.
    let resetCause = openError;
    if (openError instanceof Error && openError.message === MIGRATION_FAILURE_MESSAGE) {
      // A lock reached through the migration is still a lock — transient
      // evidence about another connection, not about the file. An engine limit
      // is the same kind of evidence: a full disk or a read-only file cannot be
      // fixed by deleting the store. Neither spends one of the bounded recovery
      // attempts.
      if (isBusySignal(openError.cause) || isEnvironmentSignal(openError.cause)) {
        await reportTransientOpenFailure(db, openError.cause);
      }
      // The corruption report rides on the reset report; a separate capture
      // would file the same unreadable file twice. The close stays with the
      // shared reset block, which closes the handle exactly once.
      if (isCorruptionSignal(openError.cause)) {
        resetCause = openError.cause;
      } else {
        // A counted failure on a readable file: the report rides on either
        // outcome below, so a separate capture would file the same failure
        // twice.
        const failureCount = await recordMigrationFailure();
        // Under the threshold the file stays: close the handle, report under
        // the migration operation, and rethrow. At the threshold, mirror the
        // corruption branch: do not close the handle here (the shared reset
        // block closes it exactly once, and the reset report covers this
        // failure) and fall through into the delete-and-recreate recovery.
        if (failureCount >= MIGRATION_FAILURE_RESET_THRESHOLD) {
          resetCause = openError.cause;
        } else {
          await keepDatabaseAndRethrow(db, openError.cause);
        }
      }
    }
    // The probe reported a lock or an engine limit, not a bad file: report it
    // and rethrow with the store intact. Deleting it would discard readable
    // data neither condition is about, and a recreated file meets the same
    // limit.
    if (isBusySignal(resetCause) || isEnvironmentSignal(resetCause)) {
      await reportTransientOpenFailure(db, resetCause);
    }
    // Wrong key, corrupt file, or a tampered key: cache and drafts are
    // recoverable losses. Close, delete the file, regenerate the key, and
    // reopen (DEC-01 step 4). This file also holds the durable chats table and
    // the harness SDK's conversation tables. This recovery is the last resort
    // for them, and it runs only when the file cannot be read.
    if (db) {
      // The probe failed after the handle opened. A handle that will not close
      // must not be replaced by a second connection to the same file: abort
      // the reset and report the original open error instead.
      if (!(await closeQuietly(db.$client))) {
        reportAbortedReset(resetCause);
      }
    } else if (resetCause instanceof Error && unclosedOpenErrors.has(resetCause)) {
      // The failed open never returned a handle, and its handle is still open.
      reportAbortedReset(resetCause);
    }
    let reopened: KVDatabase | undefined = undefined;
    try {
      // The delete is the step that removes the data, and only what it
      // actually removed may be reported: the marker is written after it
      // resolves, so a refused or failed delete can never strand a notice
      // claiming a loss that did not happen. The window this leaves is the
      // opposite one — a crash between the delete and the write reports
      // nothing — which loses an explanation in a rare process death instead of
      // inventing one the person never suffered. A marker that the keychain
      // refuses is reported by {@link markResetNotice}: the data is already
      // gone, so a silent refusal would leave a loss with no record.
      await SQLite.deleteDatabaseAsync(DATABASE_NAME);
      await markResetNotice();
      const freshKey = await generateAndStoreKey();
      reopened = await openWithKey(freshKey);
      probeSchema(reopened);
      await migrateSchema(reopened);
      // The recreated file migrated cleanly: the next failed launch counts as
      // the first, not the fourth.
      await clearMigrationFailureCount();
      Sentry.captureException(resetCause, {
        level: 'warning',
        tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
      });
      return reopened;
    } catch (resetError) {
      // The whole recovery is inside this try: a failed delete, key
      // regeneration, or reopen must report too, because the open memo makes
      // one failure reject every caller for the rest of the install.
      // Close the reopened handle before rethrowing so a failed recovery
      // cannot leak it; the delete above already removed the file.
      if (reopened) {
        await closeQuietly(reopened.$client);
      }
      Sentry.captureException(resetError, {
        level: 'error',
        tags: { 'error.subsystem': 'encrypted-kv', 'error.operation': 'reset' },
      });
      throw resetError;
    }
  }
}

let openPromise: Promise<KVDatabase> | null = null;

// After a busy failure the next caller retries the open at once; a cooldown
// only gates the retries after that first one. It keeps a lock that outlives
// `BUSY_TIMEOUT_MS` from turning every store call into a full open that
// blocks the JS thread for the busy timeout and files one Sentry event per
// call. Inside the window the memoized rejection fails fast; once the window
// passes, `openDatabase` drops that memo and the next caller reopens. The
// flag marks a memo that holds a busy rejection, so only that memo is ever
// dropped.
const BUSY_RETRY_COOLDOWN_MS = 10_000;

// The window is measured on a monotonic reading, so a device clock correction
// cannot stretch it. On `Date.now()` a step backwards leaves the recorded end
// in the future and serves the memoized rejection until the clock catches up.
function cooldownNow(): number {
  return performance.now();
}

let busyRetryNotBefore = 0;
let busyMemoRejected = false;

/** Ends the recorded busy episode: nothing is memoized and no cooldown is armed. */
function endBusyEpisode(): void {
  busyMemoRejected = false;
  busyRetryNotBefore = 0;
}

/**
 * The key lives in the keychain, which refuses every call while the device is
 * locked. A background run waits for unlock instead of failing the open, and
 * a lock during the open drops the memo so the next caller opens again.
 */
async function openWhenProtectedDataAvailable(): Promise<KVDatabase> {
  await whenProtectedDataAvailable();
  try {
    const db = await openEncryptedDatabase();
    endBusyEpisode();
    return db;
  } catch (error) {
    // The key read and write sit outside the open's own lock check, and the
    // keychain refuses them with a raw native error, not the typed one. Any
    // failure while locked drops the memo, and with it the cooldown of the
    // episode it recorded.
    if (error instanceof ProtectedDataUnavailableError || !isProtectedDataAvailable()) {
      openPromise = null;
      endBusyEpisode();
    }
    // A busy failure is transient: the lock clears, so the open must retry
    // instead of rejecting for the rest of the process. An engine limit behaves
    // the same way from the caller's side — the person frees disk space or the
    // permission is restored while the app keeps running — so it reuses this
    // retry instead of staying memoized until relaunch. The cooldown bounds the
    // retry: inside the window the memoized rejection fails fast, and a longer
    // lock or limit costs one open per window instead of one per store call.
    if (isBusySignal(error) || isEnvironmentSignal(error)) {
      if (cooldownNow() >= busyRetryNotBefore) {
        // Drop the memo and start the window. The flag stays false: nothing
        // is memoized now, and the guard must not fire on the reopen this
        // drop starts.
        openPromise = null;
        busyMemoRejected = false;
        busyRetryNotBefore = cooldownNow() + BUSY_RETRY_COOLDOWN_MS;
      } else {
        // Inside the window: the rejected promise stays memoized and the
        // guard drops it once the window passes.
        busyMemoRejected = true;
      }
    }
    throw error;
  }
}

// eslint-disable-next-line require-await, @typescript-eslint/require-await -- single-flight must memoize the open synchronously before any await; the awaits live inside the memoized open chain (same pattern as chainSave in save-chain.ts)
async function openDatabase(): Promise<KVDatabase> {
  // Single-flight: one module-level open promise, awaited by every caller.
  // The memo is kept on failure too, so every later caller rejects with the
  // same error instead of re-running the open. Retrying would delete the
  // database, regenerate the key, and report to Sentry once per call — and
  // the read cache calls on every query settle. Nothing an open failure hits
  // is transient: a wrong key, a corrupt file, and a build without SQLCipher
  // all need a relaunch or a rebuild. Two exceptions drop the memo and retry
  // on the next call: a locked device (see `openWhenProtectedDataAvailable`)
  // and a busy, locked, or engine-limit failure, which the same function
  // clears. The retry is bounded by a cooldown: inside the window the
  // memoized rejection fails fast, and once the window passes the memo is
  // dropped, so the next caller reopens after the lock cleared or the limit
  // lifted. This branch also claims the retry by clearing the flag, so
  // concurrent callers that
  // arrive while the reopen is in flight await the same promise instead of
  // each starting another open.
  if (openPromise && busyMemoRejected && cooldownNow() >= busyRetryNotBefore) {
    openPromise = null;
    busyMemoRejected = false;
  }
  openPromise ??= openWhenProtectedDataAvailable();
  return openPromise;
}

// Test-only: drops the memoized open so a test can force a fresh open
// (the same pattern as `inFlightSaveCount` in save-chain.ts).
export function resetEncryptedKvOpenForTests(): void {
  openPromise = null;
  endBusyEpisode();
}

/**
 * The encrypted database itself, for a caller that owns tables of its own.
 *
 * The chat store is the one: it hands this handle to the harness SDK, which
 * keeps the conversations in tables of its own on the same file. One file
 * means one key, one SQLCipher probe, and one delete-and-recreate recovery
 * rather than a second copy of all three. The delete runs on a failed probe,
 * on a migration rejection that carries a corruption signal, or on a
 * migration failure that has repeated on enough consecutive launches to
 * trigger the bounded recovery (`MIGRATION_FAILURE_RESET_THRESHOLD`). Locks
 * and engine limits never count toward it and never delete the file, a
 * successful migration clears the count, and every other failed migration
 * reports and rethrows with the file intact. A busy or locked failure reports
 * and rethrows the same way: a lock says nothing about the file or the key. A
 * probe that reports a lock or an engine limit keeps the file too, because
 * neither is evidence about its contents.
 */
export async function encryptedDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await openDatabase();
  return db.$client;
}

/**
 * Resolves once the store's own open attempt has settled, whether it succeeded
 * or rejected, and never rejects itself.
 *
 * The reset that writes the notice marker runs inside that first open. A
 * caller that read the marker at mount, before the open settled, would read
 * "no reset" on exactly the launch whose open cleared the file, and the loss
 * would show as an ordinary empty store until the next relaunch. Awaiting this
 * is what makes the notice appear on the launch that lost the data.
 */
export async function whenEncryptedStoreOpenSettled(): Promise<void> {
  try {
    await openDatabase();
  } catch {
    // An open that failed says nothing about the marker: the read below still
    // returns whatever the reset wrote before it failed.
  }
}

/**
 * Whether the encrypted store was reset and the person has not been told yet.
 *
 * True only for the marker's own value: any other stored value, a failed read,
 * or a locked keychain reads as "no notice", because a notice about a loss the
 * marker cannot prove must never appear.
 *
 * The read waits for the store's first open to settle first: the reset writes
 * the marker as part of that open, so a read that raced it would miss the one
 * launch the notice exists for.
 */
export async function readPersistedResetNotice(): Promise<boolean> {
  await whenEncryptedStoreOpenSettled();
  return (await readStoredValueSafe(PERSIST_RESET_NOTICE_KEY)) === '1';
}

/**
 * Clears the reset marker after the notice was dismissed. The total delete: a
 * keychain that refuses the clear leaves the marker, and the notice returns on
 * the next launch instead of failing the dismissal that already happened.
 */
export async function clearPersistedResetNotice(): Promise<void> {
  await deleteStoredValueSafe(PERSIST_RESET_NOTICE_KEY);
}

/** Reads one value; returns null when the key is absent. */
export async function getItem(scope: string, k: string): Promise<string | null> {
  validateItemKey(scope, k);
  const db = await openDatabase();
  const row = db
    .select({ v: kv.v })
    .from(kv)
    .where(and(eq(kv.scope, scope), eq(kv.k, k)))
    .get();
  return row?.v ?? null;
}

// SQLite's default bind-parameter limit leaves headroom for the scope value
// when one statement carries up to this many keys.
const MAX_KEYS_PER_BATCH_READ = 500;

/**
 * Reads many values in one scope, returning only the keys that are present.
 * Keys are deduplicated and split into bounded statements so a long chat list
 * stays within SQLite's bind-parameter limit.
 */
export async function getItems(
  scope: string,
  keys: readonly string[]
): Promise<Map<string, string>> {
  validateScope(scope);
  for (const key of keys) {
    validateItemKey(scope, key);
  }
  const unique = [...new Set(keys)];
  const found = new Map<string, string>();
  if (unique.length === 0) {
    return found;
  }
  const db = await openDatabase();
  for (let start = 0; start < unique.length; start += MAX_KEYS_PER_BATCH_READ) {
    const rows = db
      .select({ k: kv.k, v: kv.v })
      .from(kv)
      .where(
        and(
          eq(kv.scope, scope),
          inArray(kv.k, unique.slice(start, start + MAX_KEYS_PER_BATCH_READ))
        )
      )
      .all();
    for (const row of rows) {
      found.set(row.k, row.v);
    }
  }
  return found;
}

export type KvWriteOptions = {
  /** Write-time blank-text classification; omitted/null marks the row legacy. */
  readonly hasVisibleText?: boolean | null;
};

type KvWrite = {
  readonly value: string;
  readonly signal?: AbortSignal;
  readonly hasVisibleText?: boolean | null;
};

/** Writes or overwrites one value, recording `Date.now()`. */
// eslint-disable-next-line max-params -- optional visibility metadata extends the existing public setItem signature
export async function setItem(
  scope: string,
  k: string,
  value: string,
  options?: KvWriteOptions
): Promise<void> {
  await setItemWithSignal(scope, k, {
    value,
    hasVisibleText: options?.hasVisibleText ?? null,
  });
}

export async function setItemWithSignal(
  scope: string,
  k: string,
  { value: v, signal, hasVisibleText = null }: KvWrite
): Promise<void> {
  validateItemKey(scope, k);
  validateValue(v);
  const db = await openDatabase();
  if (signal?.aborted) {
    throw new Error('The storage operation was cancelled');
  }
  const updatedAt = Date.now();
  let hasVisibleTextFlag: number | null = null;
  if (hasVisibleText !== null) {
    hasVisibleTextFlag = hasVisibleText ? 1 : 0;
  }
  db.insert(kv)
    .values({ scope, k, v, updatedAt, hasVisibleText: hasVisibleTextFlag })
    .onConflictDoUpdate({
      target: [kv.scope, kv.k],
      set: { v, updatedAt, hasVisibleText: hasVisibleTextFlag },
    })
    .run();
}

type KvBatchItem = { readonly k: string; readonly value: string };

// Each row binds five parameters (scope, k, v, updated_at, has_visible_text;
// Drizzle renders the null flag as a bound parameter). Chunking at 199 rows
// keeps a statement at 995 parameters, safely below SQLite's historical 999
// parameter limit while still writing a 200-row cache batch in two statements.
const SET_ITEMS_CHUNK_SIZE = 199;
// Each delete chunk binds one scope parameter plus one key per entry.
const REMOVE_ITEMS_CHUNK_SIZE = 500;

/**
 * Writes or overwrites a batch of values in one `INSERT ... ON CONFLICT DO
 * UPDATE` per chunk, recording one `Date.now()` for the whole call. Duplicate
 * keys collapse last-write-wins. Empty input validates the scope and returns
 * without opening the database.
 */
export async function setItems(scope: string, items: readonly KvBatchItem[]): Promise<void> {
  validateScope(scope);
  if (items.length === 0) {
    return;
  }
  const deduped = new Map<string, string>();
  for (const item of items) {
    validateItemKey(scope, item.k);
    validateValue(item.value);
    deduped.set(item.k, item.value);
  }
  const db = await openDatabase();
  const updatedAt = Date.now();
  const rows = [...deduped].map(([k, v]) => ({
    scope,
    k,
    v,
    updatedAt,
    hasVisibleText: null,
  }));
  for (let start = 0; start < rows.length; start += SET_ITEMS_CHUNK_SIZE) {
    db.insert(kv)
      .values(rows.slice(start, start + SET_ITEMS_CHUNK_SIZE))
      .onConflictDoUpdate({
        target: [kv.scope, kv.k],
        set: {
          v: sql`excluded.v`,
          updatedAt: sql`excluded.updated_at`,
          hasVisibleText: sql`NULL`,
        },
      })
      .run();
  }
}

/**
 * Removes a batch of keys from one scope in a single `DELETE ... WHERE scope =
 * ? AND k IN (...)` per chunk. Duplicate keys collapse. Empty input validates
 * the scope and returns without opening the database.
 */
export async function removeItems(scope: string, keys: readonly string[]): Promise<void> {
  validateScope(scope);
  if (keys.length === 0) {
    return;
  }
  const deduped = new Set<string>();
  for (const key of keys) {
    validateItemKey(scope, key);
    deduped.add(key);
  }
  const db = await openDatabase();
  const list = [...deduped];
  for (let start = 0; start < list.length; start += REMOVE_ITEMS_CHUNK_SIZE) {
    db.delete(kv)
      .where(
        and(eq(kv.scope, scope), inArray(kv.k, list.slice(start, start + REMOVE_ITEMS_CHUNK_SIZE)))
      )
      .run();
  }
}

/** Removes one value; a missing key is not an error. */
export async function removeItem(scope: string, k: string, signal?: AbortSignal): Promise<void> {
  validateItemKey(scope, k);
  const db = await openDatabase();
  if (signal?.aborted) {
    throw new Error('The storage operation was cancelled');
  }
  db.delete(kv)
    .where(and(eq(kv.scope, scope), eq(kv.k, k)))
    .run();
}

/**
 * Removes one value only while it still equals `v`, in one statement.
 *
 * A read followed by {@link removeItem} is two store calls, so a newer write
 * under the same key can commit in the gap and be deleted by the stale caller.
 * Comparing the value inside the `DELETE` closes that window: a newer value
 * never matches `v` and survives. Returns `true` when a row was removed.
 */
export async function removeItemIfValue(scope: string, k: string, v: string): Promise<boolean> {
  validateItemKey(scope, k);
  validateValue(v);
  const db = await openDatabase();
  const result = db
    .delete(kv)
    .where(and(eq(kv.scope, scope), eq(kv.k, k), eq(kv.v, v)))
    .run();
  return result.changes > 0;
}

/** Removes every entry in exactly one scope. */
export async function clearScope(scope: string): Promise<void> {
  validateScope(scope);
  const db = await openDatabase();
  db.delete(kv).where(eq(kv.scope, scope)).run();
}

/**
 * Removes every entry whose scope starts with `prefix` in one statement.
 *
 * Uses a primary-key range predicate on the leading `scope` column so the
 * delete seeks `sqlite_autoindex_kv_1` instead of scanning the table, and `%`,
 * `_`, and other characters in `prefix` are matched literally and case-
 * sensitively instead of as SQL `LIKE` wildcards.
 */
export async function clearScopePrefix(prefix: string): Promise<void> {
  validateScope(prefix);
  // A lone surrogate has no UTF-8 encoding; SQLite replaces it with U+FFFD,
  // which sorts after the bound derived from the surrogate range and makes
  // the range match the wrong scopes. Reject it before touching the database.
  if (!isWellFormedUtf16(prefix)) {
    throw new TypeError('encrypted-kv: prefix must be well-formed UTF-16');
  }
  const upperBound = keyPrefixUpperBound(prefix);
  const db = await openDatabase();
  db.delete(kv)
    .where(
      upperBound === null
        ? gte(kv.scope, prefix)
        : and(gte(kv.scope, prefix), lt(kv.scope, upperBound))
    )
    .run();
}

/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
/** Whether every code unit in `value` is a complete surrogate pair or a BMP scalar value. */
function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) {
      return false;
    }
    // A lone surrogate surfaces as a code point in the surrogate range; a
    // complete pair surfaces as a single astral code point and is skipped whole.
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      return false;
    }
    if (codePoint > 0xffff) {
      index += 1;
    }
  }
  return true;
}

/**
 * The smallest string that sorts after every string starting with `prefix`
 * under SQLite's UTF-8 BINARY collation, or null when no such string exists
 * (every code point is U+10FFFF).
 *
 * The last code point below U+10FFFF is incremented, carrying past trailing
 * U+10FFFF code points, and the surrogate range is skipped because those code
 * points have no UTF-8 encoding.
 */
export function keyPrefixUpperBound(prefix: string): string | null {
  // oxlint-disable-next-line unicorn/prefer-spread -- iterate code points so astral characters stay whole
  const codePoints = Array.from(prefix);
  for (let index = codePoints.length - 1; index >= 0; index -= 1) {
    const codePoint = codePoints[index]?.codePointAt(0) ?? 0;
    if (codePoint !== 0x10ffff) {
      const incremented = codePoint + 1;
      const next = incremented >= 0xd800 && incremented <= 0xdfff ? 0xe000 : incremented;
      return codePoints.slice(0, index).join('') + String.fromCodePoint(next);
    }
  }
  return null;
}
/* oxlint-enable unicorn/number-literal-case */

function validateKeyPrefix(scope: string, prefix: string): void {
  validateScope(scope);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- runtime guard against a non-string call from an untyped JS caller
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TypeError('encrypted-kv: prefix must be a non-empty string');
  }
  // A lone surrogate has no UTF-8 encoding; SQLite replaces it with U+FFFD,
  // which sorts after the bound derived from the surrogate range and makes
  // the range match the wrong keys. Reject it before touching the database.
  if (!isWellFormedUtf16(prefix)) {
    throw new TypeError('encrypted-kv: prefix must be well-formed UTF-16');
  }
}

function validateMaxEntries(maxEntries: number): void {
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError('encrypted-kv: maxEntries must be a non-negative integer');
  }
}

function keyPrefixRange(scope: string, prefix: string, upperBound: string | null) {
  return and(
    eq(kv.scope, scope),
    gte(kv.k, prefix),
    upperBound === null ? undefined : lt(kv.k, upperBound)
  );
}

/**
 * Lists every key in `scope` that starts with `prefix`, in ascending primary-
 * key order.
 *
 * Uses the same primary-key range predicate on `(scope, k)` as
 * {@link removeKeyPrefix}, so the scan is bounded to the prefix and `%`, `_`,
 * and other characters in `prefix` are matched literally instead of as SQL
 * `LIKE` wildcards.
 */
export async function listKeysByPrefix(scope: string, prefix: string): Promise<string[]> {
  validateKeyPrefix(scope, prefix);
  const upperBound = keyPrefixUpperBound(prefix);
  const db = await openDatabase();
  return db
    .select({ k: kv.k })
    .from(kv)
    .where(keyPrefixRange(scope, prefix, upperBound))
    .orderBy(asc(kv.k))
    .all()
    .map(row => row.k);
}

/**
 * Removes every entry in `scope` whose key starts with `prefix`.
 *
 * Uses a primary-key range predicate on `(scope, k)` so the delete is a single
 * index-range statement and `%`, `_`, and other characters in `prefix` are
 * matched literally instead of as SQL `LIKE` wildcards.
 */
export async function removeKeyPrefix(scope: string, prefix: string): Promise<void> {
  validateKeyPrefix(scope, prefix);
  const upperBound = keyPrefixUpperBound(prefix);
  const db = await openDatabase();
  db.delete(kv)
    .where(keyPrefixRange(scope, prefix, upperBound))
    .run();
}

/**
 * Keeps at most `maxEntries` rows in one scope by deleting the oldest rows by
 * `updated_at`. Returns the number of rows removed.
 *
 * The count runs on the `(scope, updated_at, k)` covering index, so it is
 * answered from the index without reading table rows or sorting. Only an
 * overflowing scope runs a delete, and that delete selects and removes the
 * oldest overflow rows inside one SQLite statement, so no keys are marshaled
 * to JS and no async gap opens between the count and the delete.
 */
export async function evictOldestEntries(scope: string, maxEntries: number): Promise<number> {
  validateScope(scope);
  validateMaxEntries(maxEntries);
  const db = await openDatabase();
  // Pin the covering index: SQLite otherwise prefers the narrower primary-key
  // autoindex for a bare `count(*)`, which cannot answer the ordered reads.
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(sql`"kv" INDEXED BY kv_scope_updated_at`)
    .where(sql`"scope" = ${scope}`)
    .get();
  const count = row?.count ?? 0;
  if (count <= maxEntries) {
    return 0;
  }
  if (maxEntries === 0) {
    return db.delete(kv).where(eq(kv.scope, scope)).run().changes;
  }
  const overflow = count - maxEntries;
  return db
    .delete(kv)
    .where(
      sql`scope = ${scope} and k in (select k from kv where scope = ${scope} order by updated_at asc limit ${overflow})`
    )
    .run().changes;
}

/**
 * Keeps at most `maxEntries` rows in one scope whose key starts with `prefix`
 * by deleting the oldest rows by `updated_at` (tie-broken by ascending key).
 * Returns the number of rows removed.
 *
 * Counts and deletes only the `(scope, k)` primary-key range for the literal
 * prefix, so unrelated entries that share the scope are never scanned or
 * touched, and `%`, `_`, and other characters in `prefix` are matched
 * literally rather than as SQL `LIKE` wildcards. At or below the cap the call
 * is a single covering range count with no delete and no sort; overflow is
 * removed in one statement with the order deliberately pinned to scan that
 * primary-key range instead of the `updated_at` index.
 */
export async function evictOldestEntriesByPrefix(
  scope: string,
  prefix: string,
  maxEntries: number
): Promise<number> {
  validateKeyPrefix(scope, prefix);
  validateMaxEntries(maxEntries);
  const db = await openDatabase();
  const upperBound = keyPrefixUpperBound(prefix);
  const range = keyPrefixRange(scope, prefix, upperBound);
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(kv)
    .where(range)
    .get();
  const count = row?.count ?? 0;
  if (count <= maxEntries) {
    return 0;
  }
  if (maxEntries === 0) {
    return db.delete(kv).where(range).run().changes;
  }
  const overflow = count - maxEntries;
  const upperCondition = upperBound === null ? sql`` : sql` and k < ${upperBound}`;
  return db
    .delete(kv)
    .where(
      sql`scope = ${scope} and k >= ${prefix}${upperCondition} and k in (select k from kv where scope = ${scope} and k >= ${prefix}${upperCondition} order by +updated_at asc, +k asc limit ${overflow})`
    )
    .run().changes;
}

/**
 * Counts one scope's entries. The `(scope, updated_at, k)` index answers the
 * count without reading table rows, so the common at-cap check stays
 * index-only.
 */
export async function countEntries(scope: string): Promise<number> {
  validateScope(scope);
  const db = await openDatabase();
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(sql`"kv" INDEXED BY kv_scope_updated_at`)
    .where(sql`"scope" = ${scope}`)
    .get();
  return row?.count ?? 0;
}

/**
 * Lists at most `limit` of one scope's entries oldest-first (by `updated_at`,
 * then key), without values. The covering index serves both the order and the
 * entries, so no temporary B-tree sort runs.
 */
export async function listOldestKeys(scope: string, limit: number): Promise<KVPair[]> {
  validateScope(scope);
  validateLimit(limit);
  if (limit === 0) {
    return [];
  }
  const db = await openDatabase();
  return db
    .select({ k: kv.k, updatedAt: kv.updatedAt })
    .from(kv)
    .where(eq(kv.scope, scope))
    .orderBy(asc(kv.updatedAt), asc(kv.k))
    .limit(limit)
    .all();
}

/**
 * Lists one scope's entries oldest-first (by `updated_at`), without values —
 * the eviction read path.
 */
export async function listEntries(scope: string): Promise<KVPair[]> {
  validateScope(scope);
  const db = await openDatabase();
  return db
    .select({ k: kv.k, updatedAt: kv.updatedAt })
    .from(kv)
    .where(eq(kv.scope, scope))
    .orderBy(asc(kv.updatedAt))
    .all();
}

/**
 * The partial-index predicate for string drafts with no visible text. A row
 * written with metadata short-circuits on `has_visible_text` (`0` = candidate,
 * `1` = excluded); only legacy rows with `has_visible_text IS NULL` fall back
 * to the ASCII-only JSON predicate. Only `draft:*` scopes can hold draft
 * candidates, so the outer case-sensitive guard skips the check on every other
 * scope's writes while still matching the partial index.
 */
function blankStringCandidatePredicate() {
  return sql`(CASE WHEN ${kv.scope} GLOB 'draft:*' THEN (CASE WHEN ${kv.hasVisibleText} IS NULL THEN (CASE WHEN json_valid(${kv.v}) THEN json_type(${kv.v}) = 'text' AND json_extract(${kv.v}, '$') NOT GLOB '*[!-~]*' ELSE 0 END) ELSE ${kv.hasVisibleText} = 0 END) ELSE 0 END)`;
}

/**
 * Lists blank-text candidate entries with their values oldest-first after
 * `after`, at most `limit` at a time. The partial index serves the filter and
 * the `(updated_at, k)` row-value cursor seek keeps pagination bounded without
 * a temporary B-tree sort.
 */
export async function listBlankStringCandidates(
  scope: string,
  after: KVPair | null,
  limit: number
): Promise<KVValuePair[]> {
  validateScope(scope);
  validateLimit(limit);
  if (limit === 0 || !scope.startsWith('draft:')) {
    return [];
  }
  const db = await openDatabase();
  const predicate = blankStringCandidatePredicate();
  const cursor = after
    ? sql`AND (${kv.updatedAt}, ${kv.k}) > (${after.updatedAt}, ${after.k})`
    : sql``;
  const rows = db
    .select({
      k: kv.k,
      // Known-blank rows carry no payload worth transferring across the bridge.
      v: sql<string>`CASE WHEN ${kv.hasVisibleText} = 0 THEN '' ELSE ${kv.v} END`,
      updatedAt: kv.updatedAt,
      hasVisibleText: kv.hasVisibleText,
    })
    .from(kv)
    .where(sql`${kv.scope} = ${scope} AND ${predicate} ${cursor}`)
    .orderBy(asc(kv.updatedAt), asc(kv.k))
    .limit(limit)
    .all();
  return rows.map(row => ({
    k: row.k,
    v: row.v,
    updatedAt: row.updatedAt,
    hasVisibleText: row.hasVisibleText === null ? null : row.hasVisibleText !== 0,
  }));
}

/** Reads one scope's values oldest-first in one statement, for cache hydration. */
export async function listValues(scope: string): Promise<string[]> {
  validateScope(scope);
  const db = await openDatabase();
  return db
    .select({ v: kv.v })
    .from(kv)
    .where(eq(kv.scope, scope))
    .orderBy(asc(kv.updatedAt))
    .all()
    .map(row => row.v);
}

/**
 * Lists one scope's entries with their stored values oldest-first in one
 * statement, for callers that restore per-entry state from both key and value.
 * `session-attention.ts` calls it through a lazy import with a structural type.
 */
export async function listEntryValues(scope: string): Promise<KVValuePair[]> {
  validateScope(scope);
  const db = await openDatabase();
  return db
    .select({ k: kv.k, v: kv.v, updatedAt: kv.updatedAt })
    .from(kv)
    .where(eq(kv.scope, scope))
    .orderBy(asc(kv.updatedAt), asc(kv.k))
    .all();
}
