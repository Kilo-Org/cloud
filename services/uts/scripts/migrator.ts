import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';

/**
 * Applies legacy numbered SQL, then post-baseline Drizzle journal entries in order. By default
 * each file runs in its own transaction and is recorded with its SHA-256 in the same ledger.
 * A leading `-- migrator: no-transaction` comment opts a migration out of the transaction wrapper
 * for statements PostgreSQL requires outside one (such as `CREATE INDEX CONCURRENTLY`):
 * statements autocommit one at a time, transaction control and `SET LOCAL` are refused, and the
 * ledger row is written only after every statement succeeds. A failure or deadline expiry leaves
 * earlier statements committed while the migration stays pending, so every statement in such a
 * file must be idempotent and safe to replay.
 *
 * Migration sessions normally bound lock waits to DEFAULT_LOCK_TIMEOUT (5 seconds). A concurrent
 * index statement lifts lock_timeout and statement_timeout for that statement; with a deadline
 * both are capped by the remaining approved window, without one they stay unbounded for the build.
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

/** The bounded default lock wait for migration sessions and transactional migrations. */
export const DEFAULT_LOCK_TIMEOUT = '5s';

const NO_TRANSACTION_DIRECTIVE = /^--\s*migrator:\s*no-transaction\s*$/i;
const TRANSACTION_CONTROL = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare)\b/i;
const SET_LOCAL = /^set\s+local\b/i;
const FALSE_BOOLEAN = /^(?:f(?:a(?:l(?:s(?:e)?)?)?)?|n(?:o)?|of(?:f)?|0)$/;
const TRUE_BOOLEAN = /^(?:t(?:r(?:u(?:e)?)?)?|y(?:e(?:s)?)?|on|1)$/;

type SqlToken = { kind: 'word' | 'number' | 'string' | 'quoted' | 'punct'; value: string };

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
  // Poll with pg_try_advisory_lock: a session lock_timeout would otherwise abort a blocking wait.
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_catalog.pg_try_advisory_lock($1) AS locked',
      [MIGRATION_LOCK_KEY]
    );
    if (rows[0]?.locked) return;
    if (deadline === undefined) {
      await sleep(100);
      continue;
    }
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

/** A leading `-- migrator: no-transaction` comment opts out before any SQL statement. */
function optsOutOfTransaction(sql: string): boolean {
  let rest = sql.replace(/^\uFEFF/, '').trimStart();
  for (;;) {
    if (rest === '') return false;
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      const line = (end === -1 ? rest : rest.slice(0, end)).trim();
      if (NO_TRANSACTION_DIRECTIVE.test(line)) return true;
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
      if (!end) return false;
      rest = rest.slice(end).trimStart();
    } else {
      return false;
    }
  }
}

/** Replace comments, string literals, and quoted identifiers with spaces for syntax checks. */
function stripSqlNoise(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      out += '  ';
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth++;
          out += '  ';
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth--;
          out += '  ';
          i += 2;
        } else {
          out += text[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      continue;
    }
    if (char === "'") {
      const escape =
        i > 0 &&
        (text[i - 1] === 'e' || text[i - 1] === 'E') &&
        (i === 1 || !/[A-Za-z0-9_$]/.test(text[i - 2] ?? ''));
      out += ' ';
      i++;
      while (i < text.length) {
        if (escape && text[i] === '\\') {
          const width = Math.min(2, text.length - i);
          out += ' '.repeat(width);
          i += width;
          continue;
        }
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            out += '  ';
            i += 2;
            continue;
          }
          out += ' ';
          i++;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (char === '"') {
      out += ' ';
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            out += '  ';
            i += 2;
            continue;
          }
          out += ' ';
          i++;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (char === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (tag) {
        const delimiter = tag[0];
        const end = text.indexOf(delimiter, i + delimiter.length);
        const length = end === -1 ? text.length - i : end + delimiter.length - i;
        out += ' '.repeat(length);
        i += length;
        continue;
      }
    }
    out += char;
    i++;
  }
  return out;
}

/** Reads a single-quoted string starting at `start` (the opening quote). */
function readSqlString(
  text: string,
  start: number,
  escape: boolean
): { value: string; end: number } {
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    if (escape && text[i] === '\\') {
      value += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      i++;
      break;
    }
    value += text[i];
    i++;
  }
  return { value, end: i };
}

/** Tokenize SQL for statement classification, skipping comments and keeping literal values. */
function sqlTokens(text: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (char === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (
      (char === 'e' || char === 'E') &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1] ?? ''))
    ) {
      const { value, end } = readSqlString(text, i + 1, true);
      tokens.push({ kind: 'string', value });
      i = end;
      continue;
    }
    if (char === "'") {
      const { value, end } = readSqlString(text, i, false);
      tokens.push({ kind: 'string', value });
      i = end;
      continue;
    }
    if (char === '"') {
      let value = '';
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += text[i];
        i++;
      }
      tokens.push({ kind: 'quoted', value });
      continue;
    }
    if (char === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (tag) {
        const delimiter = tag[0];
        const start = i + delimiter.length;
        const end = text.indexOf(delimiter, start);
        tokens.push({
          kind: 'string',
          value: text.slice(start, end === -1 ? text.length : end),
        });
        i = end === -1 ? text.length : end + delimiter.length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(char)) {
      const start = i;
      i++;
      while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) i++;
      tokens.push({ kind: 'word', value: text.slice(start, i).toLowerCase() });
      continue;
    }
    if (/[0-9]/.test(char)) {
      const start = i;
      i++;
      while (i < text.length && /[0-9.]/.test(text[i])) i++;
      tokens.push({ kind: 'number', value: text.slice(start, i) });
      continue;
    }
    if (char === '(' || char === ')' || char === ',') {
      tokens.push({ kind: 'punct', value: char });
    }
    i++;
  }
  return tokens;
}

function isWord(token: SqlToken | undefined, word: string): boolean {
  return token?.kind === 'word' && token.value === word;
}

function isPunct(token: SqlToken | undefined, punct: string): boolean {
  return token?.kind === 'punct' && token.value === punct;
}

/** PostgreSQL's boolean input; undefined when the token is not a boolean literal. */
function booleanOption(token: SqlToken | undefined): boolean | undefined {
  if (token === undefined || token.kind === 'punct') return undefined;
  const value = token.value.trim().toLowerCase();
  if (FALSE_BOOLEAN.test(value)) return false;
  if (TRUE_BOOLEAN.test(value)) return true;
  return undefined;
}

/** Reads `CONCURRENTLY [boolean]` at `at`; the omitted value defaults to true. */
function concurrentOptionEnabled(tokens: readonly SqlToken[], at: number): boolean {
  if (!isWord(tokens[at], 'concurrently')) return false;
  const value = tokens[at + 1];
  if (value === undefined || isPunct(value, ')') || isPunct(value, ',')) return true;
  return booleanOption(value) !== false;
}

/**
 * True only for index statements that PostgreSQL requires outside a transaction block:
 * CREATE [UNIQUE] INDEX CONCURRENTLY, DROP INDEX CONCURRENTLY, and REINDEX with
 * CONCURRENTLY in its option list or after its target kind.
 */
function isConcurrentIndexStatement(text: string): boolean {
  const tokens = sqlTokens(text);
  if (isWord(tokens[0], 'create')) {
    const index = isWord(tokens[1], 'unique') ? 2 : 1;
    return isWord(tokens[index], 'index') && isWord(tokens[index + 1], 'concurrently');
  }
  if (isWord(tokens[0], 'drop')) {
    return isWord(tokens[1], 'index') && isWord(tokens[2], 'concurrently');
  }
  if (!isWord(tokens[0], 'reindex')) return false;
  let i = 1;
  if (isPunct(tokens[i], '(')) {
    let depth = 0;
    const start = i;
    for (; i < tokens.length; i++) {
      if (isPunct(tokens[i], '(')) depth++;
      else if (isPunct(tokens[i], ')') && --depth === 0) {
        i++;
        break;
      }
    }
    if (depth !== 0) return false;
    for (let k = start + 1; k < i - 1; k++) {
      if (k !== start + 1 && !isPunct(tokens[k - 1], ',')) continue;
      if (concurrentOptionEnabled(tokens, k)) return true;
    }
  }
  if (!['index', 'table', 'schema', 'database', 'system'].some(kind => isWord(tokens[i], kind))) {
    return false;
  }
  return isWord(tokens[i + 1], 'concurrently');
}

/** Split legacy SQL at breakpoint comments and top-level semicolons. */
function splitLegacyStatements(source: string): string[] {
  return source.split('--> statement-breakpoint').flatMap(chunk => {
    const noise = stripSqlNoise(chunk);
    const statements: string[] = [];
    let start = 0;
    let depth = 0;
    for (let i = 0; i < noise.length; i++) {
      const char = noise[i];
      if (char === '(') depth++;
      else if (char === ')') depth = Math.max(0, depth - 1);
      else if (char === ';' && depth === 0) {
        const statement = statementStart(chunk.slice(start, i + 1));
        if (statement) statements.push(statement);
        start = i + 1;
      }
    }
    const tail = statementStart(chunk.slice(start));
    if (tail) statements.push(tail);
    return statements;
  });
}

function splitStatements(source: string): string[] {
  return source.split('--> statement-breakpoint').map(statementStart).filter(Boolean);
}

type PreparedMigration = {
  migration: Migration;
  nonTransactional: boolean;
  statements: string[];
};

function prepareMigration(migration: Migration): PreparedMigration {
  const nonTransactional = optsOutOfTransaction(migration.sql);
  const drizzle = migration.name.startsWith('drizzle/');
  if (!nonTransactional && !drizzle) {
    return { migration, nonTransactional, statements: [] };
  }
  const statements = drizzle
    ? splitStatements(migration.sql)
    : splitLegacyStatements(migration.sql);
  if (statements.length === 0) {
    throw new MigrationStateError(
      drizzle ? 'Empty Drizzle migration' : 'Empty non-transactional migration'
    );
  }
  for (const text of statements) {
    const normalized = stripSqlNoise(text).trimStart();
    if (TRANSACTION_CONTROL.test(normalized)) {
      throw new MigrationStateError(
        drizzle
          ? 'Drizzle migrations may not control transactions'
          : 'Non-transactional migrations may not control transactions'
      );
    }
    if (nonTransactional) {
      if (SET_LOCAL.test(normalized)) {
        throw new MigrationStateError('Non-transactional migrations may not use SET LOCAL');
      }
    } else if (isConcurrentIndexStatement(text)) {
      throw new MigrationStateError(
        'Drizzle migrations with CONCURRENTLY index statements must opt in with -- migrator: no-transaction'
      );
    }
  }
  return { migration, nonTransactional, statements };
}

async function applyDrizzleMigration(
  client: pg.Client,
  statements: readonly string[]
): Promise<void> {
  await client.query('SET LOCAL ROLE uts_owner');
  for (const text of statements) {
    // The extended protocol rejects a second statement, including hidden transaction control.
    await client.query({ text, queryMode: 'extended' });
  }
}

async function applyNonTransactionalMigration(
  client: pg.Client,
  migration: Migration,
  statements: readonly string[],
  deadline: number | undefined
): Promise<void> {
  const drizzle = migration.name.startsWith('drizzle/');
  let roleNeedsReset = true;
  try {
    if (drizzle) await client.query('SET ROLE uts_owner');
    for (const text of statements) {
      assertWithinWindow(deadline);
      if (isConcurrentIndexStatement(text)) {
        // Concurrent index builds may wait on other sessions, so they lift the 5s default.
        // With a deadline, cap both waits at the remaining approved window instead of 0.
        const timeout = deadline === undefined ? 0 : Math.max(1, deadline - Date.now());
        await client.query(`SET lock_timeout = ${timeout}`);
        await client.query(`SET statement_timeout = ${timeout}`);
        try {
          await client.query({ text, queryMode: 'extended' });
        } finally {
          await client.query(`SET lock_timeout = '${DEFAULT_LOCK_TIMEOUT}'`);
          await client.query('RESET statement_timeout');
        }
      } else {
        await client.query({ text, queryMode: 'extended' });
      }
    }
    // Record as the admin role only after every statement succeeded and the window is open.
    assertWithinWindow(deadline);
    await client.query('RESET ROLE');
    roleNeedsReset = false;
    await client.query('INSERT INTO uts_migrations.applied (name, checksum) VALUES ($1, $2)', [
      migration.name,
      migration.checksum,
    ]);
  } finally {
    if (roleNeedsReset) await client.query('RESET ROLE');
    await client.query(`SET lock_timeout = '${DEFAULT_LOCK_TIMEOUT}'`);
    await client.query('RESET statement_timeout');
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
    await client.query(`SET lock_timeout = '${DEFAULT_LOCK_TIMEOUT}'`);
    const prefixLength = await readAppliedPrefixLength(client, migrations);
    const alreadyApplied = migrations.slice(0, prefixLength).map(({ name }) => name);
    const pending = migrations.slice(prefixLength);
    const approved = !approvePending || (await approvePending(pending.map(({ name }) => name)));
    if (!approved || pending.length === 0) {
      return { alreadyApplied, applied: [] };
    }
    assertWithinWindow(lockDeadline);
    const prepared = pending.map(prepareMigration);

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
    for (const { migration, nonTransactional, statements } of prepared) {
      assertWithinWindow(lockDeadline);
      if (nonTransactional) {
        await applyNonTransactionalMigration(client, migration, statements, lockDeadline);
        continue;
      }
      await client.query('BEGIN');
      try {
        assertWithinWindow(lockDeadline);
        await client.query(`SET LOCAL lock_timeout = '${DEFAULT_LOCK_TIMEOUT}'`);
        if (migration.name.startsWith('drizzle/')) {
          await applyDrizzleMigration(client, statements);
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
