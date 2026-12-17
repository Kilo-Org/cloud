import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';

/**
 * Applies legacy numbered SQL, then post-baseline Drizzle journal entries in order. Each file
 * runs in its own transaction and is recorded with its SHA-256 in the same ledger.
 *
 * The production launcher connects as the database's admin login with verified TLS, directly or
 * through the project's session pooler. It never sends these transactions through the Worker.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url).href);
export const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle', import.meta.url).href);

const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
const DRIZZLE_TAG = /^\d{4}_[a-z0-9_]+$/;
export const migrationName = z.string().regex(/^(?:drizzle\/)?\d{4}_[a-z0-9_]+\.sql$/);
const BASELINE_MARKER = '_drizzle_baseline.sql';
const baselineHeader =
  /^-- Drizzle baseline: (\d{4}_[a-z0-9_]+) ([a-f0-9]{64})\n-- Legacy prefix: ([a-f0-9]{64})\n/;
const journalSchema = z.strictObject({
  version: z.literal('7'),
  dialect: z.literal('postgresql'),
  entries: z
    .array(
      z.strictObject({
        idx: z.number().int().nonnegative(),
        version: z.literal('7'),
        when: z.number().int().positive(),
        tag: z.string().regex(DRIZZLE_TAG),
        breakpoints: z.boolean(),
      })
    )
    .nonempty(),
});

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

/**
 * Refuses a write once the approved window has ended. Rechecked immediately before the first
 * write and before each migration transaction, so a long lock wait, main check, or earlier
 * migration cannot carry later writes past the deadline the operator approved.
 */
function assertWithinWindow(deadline: number | undefined): void {
  if (deadline !== undefined && Date.now() >= deadline) {
    throw new MigrationStateError('The migration window has ended');
  }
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

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

async function readMigration(dir: string, file: string, name = file): Promise<Migration> {
  const bytes = await readFile(path.join(dir, file));
  return { name, sql: bytes.toString('utf8'), checksum: sha256(bytes) };
}

export async function loadLegacyMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const names = await sqlFiles(dir);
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
    migrations.push(await readMigration(dir, name));
  }
  return migrations;
}

async function sqlFiles(dir: string): Promise<string[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter(entry =>
    entry.name.endsWith('.sql')
  );
  if (entries.some(entry => !entry.isFile())) {
    throw new MigrationStateError('Migration SQL must be regular files');
  }
  return entries.map(entry => entry.name).sort();
}

export function legacyPrefixChecksum(legacy: readonly Migration[]): string {
  return sha256(legacy.map(({ name, checksum }) => `${name} ${checksum}\n`).join(''));
}

export async function baselineArtifactChecksum(dir: string, tag: string): Promise<string> {
  const [sql, snapshot] = await Promise.all([
    readFile(path.join(dir, `${tag}.sql`)),
    readFile(path.join(dir, 'meta', '0000_snapshot.json')),
  ]);
  return createHash('sha256').update(sql).update('\0').update(snapshot).digest('hex');
}

export async function loadMigrations(
  dir = MIGRATIONS_DIR,
  drizzleDir = dir === MIGRATIONS_DIR ? DRIZZLE_DIR : undefined
): Promise<Migration[]> {
  const legacy = await loadLegacyMigrations(dir);
  const marker = legacy.findIndex(({ name }) => name.endsWith(BASELINE_MARKER));
  const files =
    drizzleDir === undefined
      ? undefined
      : await sqlFiles(drizzleDir).catch((error: unknown) => {
          if (z.object({ code: z.literal('ENOENT') }).safeParse(error).success) return undefined;
          throw error;
        });
  if (marker === -1 && files === undefined) return legacy;
  const baseline = legacy[marker];
  if (baseline === undefined || marker !== legacy.length - 1 || !drizzleDir || !files) {
    throw new MigrationStateError('Drizzle requires one final numbered baseline marker');
  }
  const header = baselineHeader.exec(baseline.sql);
  if (header?.[1] === undefined || legacyPrefixChecksum(legacy.slice(0, marker)) !== header[3]) {
    throw new MigrationStateError('The baseline does not pin this legacy migration prefix');
  }
  const journal = journalSchema.parse(
    JSON.parse(await readFile(path.join(drizzleDir, 'meta', '_journal.json'), 'utf8'))
  );
  const unlisted = new Set(files);
  let previousWhen = 0;
  for (const [index, entry] of journal.entries.entries()) {
    const file = `${entry.tag}.sql`;
    if (
      entry.idx !== index ||
      !entry.tag.startsWith(`${String(index).padStart(4, '0')}_`) ||
      entry.when <= previousWhen ||
      !unlisted.delete(file)
    ) {
      throw new MigrationStateError('Invalid Drizzle journal order or missing migration file');
    }
    previousWhen = entry.when;
    if (index === 0) {
      if (
        entry.tag !== header[1] ||
        (await baselineArtifactChecksum(drizzleDir, entry.tag)) !== header[2]
      ) {
        throw new MigrationStateError('The Drizzle baseline artifact does not match its marker');
      }
      continue;
    }
    legacy.push(await readMigration(drizzleDir, file, `drizzle/${file}`));
  }
  if (unlisted.size !== 0) throw new MigrationStateError('Unlisted Drizzle migration file');
  return legacy;
}

/** Strip leading SQL comments, including PostgreSQL's nested block comments. */
function statementStart(text: string): string {
  let rest = text.trimStart();
  for (;;) {
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      rest = end === -1 ? '' : rest.slice(end + 1).trimStart();
    } else if (rest.startsWith('/*')) {
      let depth = 1;
      let end = 0;
      for (const token of rest.slice(2).matchAll(/\/\*|\*\//g)) {
        depth += token[0] === '/*' ? 1 : -1;
        if (depth !== 0) continue;
        end = token.index + 4;
        break;
      }
      if (!end) throw new MigrationStateError('Unclosed Drizzle migration comment');
      rest = rest.slice(end).trimStart();
    } else if (rest.startsWith(';')) {
      rest = rest.slice(1).trimStart();
    } else {
      return rest;
    }
  }
}

type ConcurrentIndexMigrationStatement = { text: string; name: string; schema: string | null };

type DrizzleMigrationPlan =
  | { kind: 'transactional'; statements: string[] }
  | { kind: 'concurrent-indexes'; statements: ConcurrentIndexMigrationStatement[] };

const concurrentIndexPrefix = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+/i;
const concurrentIndexHeader =
  /^(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_$]*))\s+ON\s+(?:(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_$]*))\s*\.\s*)?(?:"((?:""|[^"])+)"|([A-Za-z_][A-Za-z0-9_$]*))/i;

function unquoteIdentifier(
  quoted: string | undefined,
  bare: string | undefined
): string | undefined {
  if (quoted !== undefined) return quoted.replace(/""/g, '"');
  return bare;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function parseConcurrentIndex(text: string): ConcurrentIndexMigrationStatement | null {
  const prefix = concurrentIndexPrefix.exec(text);
  if (!prefix) return null;
  const rest = text.slice(prefix[0].length).replace(/^IF\s+NOT\s+EXISTS\s+/i, '');
  const header = concurrentIndexHeader.exec(rest);
  const name = unquoteIdentifier(header?.[1], header?.[2]);
  if (!header || name === undefined) {
    throw new MigrationStateError('Concurrent index statements must declare an index name');
  }
  return { text, name, schema: unquoteIdentifier(header[3], header[4]) ?? null };
}

function planDrizzleMigration(source: string): DrizzleMigrationPlan {
  const statements = source.split('--> statement-breakpoint').map(statementStart).filter(Boolean);
  if (statements.length === 0) throw new MigrationStateError('Empty Drizzle migration');
  for (const text of statements) {
    if (/^(begin|start|commit|end|rollback|abort|savepoint|release|prepare)\b/i.test(text)) {
      throw new MigrationStateError('Drizzle migrations may not control transactions');
    }
  }
  const concurrent = statements.map(parseConcurrentIndex);
  if (concurrent.some(statement => statement !== null)) {
    const indexes = concurrent.filter(
      (statement): statement is ConcurrentIndexMigrationStatement => statement !== null
    );
    if (indexes.length !== statements.length) {
      throw new MigrationStateError(
        'Drizzle migrations may not mix CREATE INDEX CONCURRENTLY with other statements'
      );
    }
    return { kind: 'concurrent-indexes', statements: indexes };
  }
  return { kind: 'transactional', statements };
}

async function applyDrizzleStatements(
  client: pg.Client,
  statements: readonly string[]
): Promise<void> {
  await client.query('SET LOCAL ROLE uts_owner');
  for (const text of statements) {
    // The extended protocol rejects a second statement, including hidden transaction control.
    await client.query({ text, queryMode: 'extended' });
  }
}

async function applyConcurrentIndexMigration(
  client: pg.Client,
  statements: readonly ConcurrentIndexMigrationStatement[],
  deadline: number | undefined
): Promise<void> {
  try {
    await client.query('SET ROLE uts_owner');
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    for (const statement of statements) {
      assertWithinWindow(deadline);
      const { rows } = await client.query<{ valid: boolean }>(
        `SELECT index_status.indisvalid AS valid
         FROM pg_catalog.pg_index AS index_status
         JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_status.indexrelid
         JOIN pg_catalog.pg_namespace AS index_namespace
           ON index_namespace.oid = index_class.relnamespace
         WHERE index_class.relname = $1
           AND index_namespace.nspname = COALESCE($2, current_schema())`,
        [statement.name, statement.schema]
      );
      assertWithinWindow(deadline);
      const existing = rows[0];
      if (existing?.valid) continue;
      if (existing) {
        const target =
          statement.schema === null
            ? quoteIdentifier(statement.name)
            : `${quoteIdentifier(statement.schema)}.${quoteIdentifier(statement.name)}`;
        await client.query({
          text: `DROP INDEX CONCURRENTLY IF EXISTS ${target}`,
          queryMode: 'extended',
        });
        assertWithinWindow(deadline);
      }
      await client.query({ text: statement.text, queryMode: 'extended' });
    }
  } finally {
    try {
      await client.query('RESET ROLE');
    } finally {
      try {
        await client.query('RESET statement_timeout');
      } finally {
        await client.query('RESET lock_timeout');
      }
    }
  }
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

async function assertOwnerDefaults(client: pg.Client, identityInstalled: boolean) {
  const { rows } = await client.query<{ matches: boolean; global: boolean }>(`
    SELECT defaclnamespace = 0 AS global,
      (defaclobjtype = 'f' AND defaclacl::text = '{uts_owner=X/uts_owner}') AS matches
    FROM pg_catalog.pg_default_acl
    WHERE defaclrole = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'uts_owner')
      AND (defaclnamespace = 0 OR defaclnamespace IN (
        SELECT oid FROM pg_catalog.pg_namespace WHERE nspname IN ('uts', 'uts_read')
      ))
  `);
  if (rows.some(row => !row.global)) {
    throw new MigrationStateError('UTS owner per-schema default ACLs differ from the baseline');
  }
  if (rows.length > 1 || (rows[0]?.matches !== true && (identityInstalled || rows.length !== 0))) {
    throw new MigrationStateError('UTS owner global default ACLs differ from the baseline');
  }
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
    assertWithinWindow(lockDeadline);

    if (migrations.some(({ name }) => name.endsWith(BASELINE_MARKER))) {
      await assertOwnerDefaults(client, alreadyApplied.includes('0001_identity.sql'));
    }

    // Skip CREATE SCHEMA/TABLE when the ledger already exists so leased logins do not need
    // database-wide CREATE privileges to record applied migrations after `RESET ROLE`.
    const { rows: ledgerCheck } = await client.query<{ present: boolean }>(
      `SELECT pg_catalog.to_regclass('uts_migrations.applied') IS NOT NULL AS present`
    );
    if (!ledgerCheck[0]?.present) {
      await client.query('CREATE SCHEMA IF NOT EXISTS uts_migrations');
      await client.query(
        `CREATE TABLE IF NOT EXISTS uts_migrations.applied (
           name text PRIMARY KEY,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`
      );
    }
    for (const migration of pending) {
      assertWithinWindow(lockDeadline);
      const plan = migration.name.startsWith('drizzle/')
        ? planDrizzleMigration(migration.sql)
        : undefined;
      if (plan?.kind === 'concurrent-indexes') {
        await applyConcurrentIndexMigration(client, plan.statements, lockDeadline);
        assertWithinWindow(lockDeadline);
        await client.query('INSERT INTO uts_migrations.applied (name, checksum) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        continue;
      }
      await client.query('BEGIN');
      try {
        assertWithinWindow(lockDeadline);
        if (plan !== undefined) {
          await applyDrizzleStatements(client, plan.statements);
        } else {
          await client.query(migration.sql);
        }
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
    return { alreadyApplied, applied: pending.map(({ name }) => name) };
  } finally {
    await client.query('SELECT pg_catalog.pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
  }
}
