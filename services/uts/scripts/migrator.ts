import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/**
 * Applies the identity-store migrations: plain SQL files named `NNNN_name.sql`, run in name order,
 * each in its own transaction. Each applied file is recorded with its SHA-256, so a second run
 * applies nothing and a file that changed after it was applied stops the run.
 *
 * The production launcher connects as the database's admin login with verified TLS, directly or
 * through the project's session pooler. It never sends these transactions through the Worker.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url).href);

const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;

/** An arbitrary constant that serializes concurrent migration runs on one database. */
const MIGRATION_LOCK_KEY = 7_420_310_551;

export type Migration = { name: string; sql: string; checksum: string };

export type MigrationRun = { applied: string[]; alreadyApplied: string[] };

export class MigrationStateError extends Error {
  override name = 'MigrationStateError';
}

export class MigrationLockTimeoutError extends Error {
  override name = 'MigrationLockTimeoutError';
}

/** Takes the migration lock, waiting for it at most until `deadline` (epoch milliseconds). */
async function takeLock(client: pg.Client, deadline: number | undefined): Promise<void> {
  if (deadline === undefined) {
    await client.query('SELECT pg_catalog.pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    return;
  }
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_catalog.pg_try_advisory_lock($1) AS locked',
      [MIGRATION_LOCK_KEY]
    );
    if (rows[0]?.locked) return;
    const left = deadline - Date.now();
    if (left <= 0) throw new MigrationLockTimeoutError('The migration lock was not free in time');
    await sleep(Math.min(left, 1000));
  }
}

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = (await readdir(dir)).filter(name => name.endsWith('.sql')).sort();
  const migrations: Migration[] = [];
  let previousNumber: string | undefined;
  for (const name of names) {
    if (!MIGRATION_FILE.test(name)) {
      throw new MigrationStateError(`Migration file name ${name} does not match NNNN_name.sql`);
    }
    const number = name.slice(0, 4);
    if (number === previousNumber) {
      throw new MigrationStateError(`More than one migration uses number ${number}`);
    }
    previousNumber = number;
    const sql = await readFile(path.join(dir, name), 'utf8');
    migrations.push({ name, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  return migrations;
}

async function recordedChecksums(client: pg.Client): Promise<Map<string, string>> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const { rows } = await client.query<{ present: boolean }>(
      `SELECT pg_catalog.to_regclass('uts_migrations.applied') IS NOT NULL AS present`
    );
    if (!rows[0]?.present) return new Map();
    const result = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM uts_migrations.applied ORDER BY name COLLATE "C"'
    );
    return new Map(result.rows.map(row => [row.name, row.checksum]));
  } finally {
    await client.query('ROLLBACK');
  }
}

function appliedPrefixLength(
  migrations: readonly Migration[],
  recorded: ReadonlyMap<string, string>
): number {
  const known = new Set(migrations.map(migration => migration.name));
  for (const name of recorded.keys()) {
    if (!known.has(name)) {
      throw new MigrationStateError(`Applied migration ${name} has no file`);
    }
  }

  for (const [index, migration] of migrations.entries()) {
    if (index === recorded.size) break;
    const checksum = recorded.get(migration.name);
    if (checksum === undefined) {
      throw new MigrationStateError(
        `Migration ${migration.name} sorts before an applied migration; add new files at the end`
      );
    }
    if (checksum !== migration.checksum) {
      throw new MigrationStateError(`Migration ${migration.name} changed after it was applied`);
    }
  }
  return recorded.size;
}

export async function readAppliedPrefixLength(
  client: pg.Client,
  migrations: readonly Migration[]
): Promise<number> {
  return appliedPrefixLength(migrations, await recordedChecksums(client));
}

/**
 * Applies the pending migrations under the migration lock. With `lockDeadline` (epoch
 * milliseconds) it waits for the lock only until then. `approvePending` sees the pending names
 * while the lock is held, right before the first write; returning false writes nothing.
 */
export async function applyMigrations(
  client: pg.Client,
  migrations: readonly Migration[],
  approvePending?: (names: readonly string[]) => boolean | Promise<boolean>,
  lockDeadline?: number
): Promise<MigrationRun> {
  await takeLock(client, lockDeadline);
  try {
    const prefixLength = await readAppliedPrefixLength(client, migrations);
    const alreadyApplied = migrations.slice(0, prefixLength).map(({ name }) => name);
    const pending = migrations.slice(prefixLength);
    const approved = !approvePending || (await approvePending(pending.map(({ name }) => name)));
    if (!approved || pending.length === 0) {
      return { alreadyApplied, applied: [] };
    }

    await client.query('CREATE SCHEMA IF NOT EXISTS uts_migrations');
    await client.query(
      `CREATE TABLE IF NOT EXISTS uts_migrations.applied (
         name text PRIMARY KEY,
         checksum text NOT NULL,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`
    );

    for (const migration of pending) {
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        // A migration may act as another role (`SET LOCAL ROLE uts_owner`); record it as the admin.
        await client.query('RESET ROLE');
        await client.query('INSERT INTO uts_migrations.applied (name, checksum) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    const recorded = await recordedChecksums(client);
    if (appliedPrefixLength(migrations, recorded) !== migrations.length) {
      throw new MigrationStateError('The migration ledger does not contain every migration');
    }
    return { alreadyApplied, applied: [...recorded.keys()].slice(prefixLength) };
  } finally {
    await client.query('SELECT pg_catalog.pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
  }
}
