import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';

/**
 * Applies legacy numbered SQL, then post-baseline Drizzle journal entries in order. Each file
 * is recorded with its SHA-256 in the same ledger. Most migrations run in their own transaction;
 * a Drizzle migration containing only concurrent index builds runs outside a transaction and is
 * recorded only after every index is valid.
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

const IDENTIFIER = String.raw`(?:"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*)`;
const CONCURRENT_INDEX_START = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i;
const CONCURRENT_INDEX_IF_NOT_EXISTS =
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\b/i;
const CONCURRENT_INDEX_STATEMENT = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+CONCURRENTLY\\s+(?:(${IDENTIFIER})\\.)?(${IDENTIFIER})\\s+ON\\s+(?:ONLY\\s+)?(?:(${IDENTIFIER})\\.)?(${IDENTIFIER})(?=\\s|\\()`,
  'i'
);
const TRANSACTION_CONTROL = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare)\b/i;

export type ConcurrentIndexStatement = {
  text: string;
  indexSchema: string;
  indexName: string;
  tableSchema: string;
  tableName: string;
};

export type DrizzleMigrationPlan =
  | { mode: 'transactional'; statements: string[] }
  | { mode: 'concurrent'; statements: ConcurrentIndexStatement[] };

function unquoteIdentifier(token: string): string {
  return token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token.toLowerCase();
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function parseDrizzleMigration(source: string): DrizzleMigrationPlan {
  const statements = source.split('--> statement-breakpoint').map(statementStart).filter(Boolean);
  if (statements.length === 0) throw new MigrationStateError('Empty Drizzle migration');
  for (const text of statements) {
    if (TRANSACTION_CONTROL.test(text)) {
      throw new MigrationStateError('Drizzle migrations may not control transactions');
    }
  }
  const concurrent = statements.map(text => CONCURRENT_INDEX_START.test(text));
  if (concurrent.some(Boolean) && concurrent.some(flag => !flag)) {
    throw new MigrationStateError(
      'Drizzle migrations may not mix concurrent index builds with transactional statements'
    );
  }
  if (!concurrent.some(Boolean)) return { mode: 'transactional', statements };
  const parsed: ConcurrentIndexStatement[] = [];
  for (const text of statements) {
    if (CONCURRENT_INDEX_IF_NOT_EXISTS.test(text)) {
      throw new MigrationStateError('Concurrent index builds may not use IF NOT EXISTS');
    }
    const match = CONCURRENT_INDEX_STATEMENT.exec(text);
    if (!match?.[2] || !match[4]) {
      throw new MigrationStateError('Unrecognized concurrent index statement');
    }
    if (match[1] !== undefined) {
      throw new MigrationStateError('Concurrent index names may not be schema-qualified');
    }
    if (match[3] === undefined) {
      throw new MigrationStateError('Concurrent index statements must schema-qualify the table');
    }
    const tableSchema = unquoteIdentifier(match[3]);
    parsed.push({
      text,
      // PostgreSQL always creates the index in the table's schema and forbids qualifying its name.
      indexSchema: tableSchema,
      indexName: unquoteIdentifier(match[2]),
      tableSchema,
      tableName: unquoteIdentifier(match[4]),
    });
  }
  return { mode: 'concurrent', statements: parsed };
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

type ConcurrentIndexState = { valid: boolean; definition: string };

type SqlToken =
  | { kind: 'word'; value: string }
  | { kind: 'quoted'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: string }
  | { kind: 'symbol'; value: string };

const EXPRESSION_KEYWORDS = new Set([
  'all',
  'and',
  'any',
  'array',
  'as',
  'asymmetric',
  'between',
  'case',
  'cast',
  'collate',
  'desc',
  'distinct',
  'else',
  'end',
  'escape',
  'exists',
  'false',
  'first',
  'from',
  'ilike',
  'in',
  'is',
  'last',
  'like',
  'not',
  'null',
  'nulls',
  'or',
  'overlaps',
  'similar',
  'some',
  'symmetric',
  'then',
  'to',
  'true',
  'unknown',
  'when',
]);
const TEXT_LIKE_TYPES = new Set([
  'text',
  'character varying',
  'varchar',
  'character',
  'bpchar',
  'char',
]);
const SQL_OPERATORS = [
  '!~~*',
  '!~~',
  '~~*',
  '!~*',
  '->>',
  '#>>',
  '::',
  '<>',
  '!=',
  '<=',
  '>=',
  '||',
  '&&',
  '@>',
  '<@',
  '->',
  '#>',
  '<<',
  '>>',
  '?|',
  '?&',
  '~~',
  '!~',
  '~*',
  '@@',
  '@?',
];

type NameToken = { kind: 'word'; value: string } | { kind: 'quoted'; value: string };

function isWord(token: SqlToken | undefined, value?: string): boolean {
  return token?.kind === 'word' && (value === undefined || token.value === value);
}

function isSymbol(token: SqlToken | undefined, value?: string): boolean {
  return token?.kind === 'symbol' && (value === undefined || token.value === value);
}

function isNameToken(token: SqlToken | undefined): token is NameToken {
  return token?.kind === 'word' || token?.kind === 'quoted';
}

function isIdentifierToken(token: SqlToken | undefined): boolean {
  return (
    token?.kind === 'quoted' ||
    (token?.kind === 'word' && !EXPRESSION_KEYWORDS.has(token.value))
  );
}

function isLiteralToken(token: SqlToken | undefined): boolean {
  return (
    token?.kind === 'string' ||
    token?.kind === 'number' ||
    (token?.kind === 'word' &&
      (token.value === 'true' || token.value === 'false' || token.value === 'null'))
  );
}

function matchingDelimiter(
  tokens: readonly SqlToken[],
  open: number,
  opening: string,
  closing: string
): number | undefined {
  let depth = 0;
  for (let index = open; index < tokens.length; index++) {
    if (isSymbol(tokens[index], opening)) depth++;
    else if (isSymbol(tokens[index], closing)) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

function matchingOpenDelimiter(
  tokens: readonly SqlToken[],
  close: number,
  opening: string,
  closing: string
): number | undefined {
  let depth = 0;
  for (let index = close; index >= 0; index--) {
    if (isSymbol(tokens[index], closing)) depth++;
    else if (isSymbol(tokens[index], opening)) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return undefined;
}

function sqlTokens(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;
  while (index < sql.length) {
    const ch = sql.charAt(index);
    if (/\s/.test(ch)) {
      index++;
      continue;
    }
    if (ch === '-' && sql[index + 1] === '-') {
      const newline = sql.indexOf('\n', index + 2);
      index = newline === -1 ? sql.length : newline + 1;
      continue;
    }
    if (ch === '/' && sql[index + 1] === '*') {
      let depth = 1;
      index += 2;
      while (index < sql.length && depth > 0) {
        if (sql[index] === '/' && sql[index + 1] === '*') {
          depth++;
          index += 2;
        } else if (sql[index] === '*' && sql[index + 1] === '/') {
          depth--;
          index += 2;
        } else {
          index++;
        }
      }
      continue;
    }
    if (ch === '"') {
      let value = '';
      index++;
      while (index < sql.length) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            value += '"';
            index += 2;
          } else {
            index++;
            break;
          }
        } else {
          value += sql[index];
          index++;
        }
      }
      tokens.push({ kind: 'quoted', value });
      continue;
    }
    if (ch === "'") {
      let value = '';
      index++;
      while (index < sql.length) {
        if (sql[index] === "'") {
          if (sql[index + 1] === "'") {
            value += "'";
            index += 2;
          } else {
            index++;
            break;
          }
        } else {
          value += sql[index];
          index++;
        }
      }
      tokens.push({ kind: 'string', value });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = index + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql.charAt(end))) end++;
      tokens.push({ kind: 'word', value: sql.slice(index, end).toLowerCase() });
      index = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = index + 1;
      while (end < sql.length && /[0-9.]/.test(sql.charAt(end))) end++;
      tokens.push({ kind: 'number', value: sql.slice(index, end) });
      index = end;
      continue;
    }
    const operator = SQL_OPERATORS.find(value => sql.startsWith(value, index));
    if (operator !== undefined) {
      tokens.push({ kind: 'symbol', value: operator === '!=' ? '<>' : operator });
      index += operator.length;
      continue;
    }
    tokens.push({ kind: 'symbol', value: ch });
    index++;
  }
  return tokens;
}

function typeTokenKey(token: SqlToken): string {
  if (token.kind === 'word') return token.value;
  if (token.kind === 'quoted') {
    return token.value === token.value.toLowerCase() ? token.value : `q:${token.value}`;
  }
  if (token.kind === 'string') return `s:${JSON.stringify(token.value)}`;
  if (token.kind === 'number') return `n:${token.value}`;
  return token.value;
}

type CastType = { end: number; base: string; text: string };

function skipTypeName(tokens: readonly SqlToken[], start: number): CastType | undefined {
  const first = tokens[start];
  if (!isNameToken(first)) return undefined;
  const parts: SqlToken[] = [first];
  const baseWords: string[] = first.kind === 'word' ? [first.value] : [];
  let index = start + 1;
  while (isSymbol(tokens[index], '.') && isNameToken(tokens[index + 1])) {
    const dot = tokens[index];
    const part = tokens[index + 1];
    if (dot === undefined || part === undefined) break;
    parts.push(dot, part);
    index += 2;
  }
  for (;;) {
    const token = tokens[index];
    if (isWord(token, 'varying') || isWord(token, 'precision')) {
      parts.push(token);
      baseWords.push(token.value);
      index++;
      continue;
    }
    if (isSymbol(token, '(')) {
      const close = matchingDelimiter(tokens, index, '(', ')');
      if (close === undefined) return undefined;
      parts.push(...tokens.slice(index, close + 1));
      index = close + 1;
      continue;
    }
    const next = tokens[index + 1];
    const after = tokens[index + 2];
    if (
      (isWord(token, 'with') || isWord(token, 'without')) &&
      isWord(next, 'time') &&
      isWord(after, 'zone')
    ) {
      parts.push(token, next, after);
      baseWords.push(token.value, 'time', 'zone');
      index += 3;
      continue;
    }
    break;
  }
  while (isSymbol(tokens[index], '[')) {
    const close = matchingDelimiter(tokens, index, '[', ']');
    if (close === undefined) return undefined;
    parts.push(...tokens.slice(index, close + 1));
    index = close + 1;
  }
  return {
    end: index,
    base: baseWords.join(' ').trim(),
    text: parts.map(typeTokenKey).join(' '),
  };
}

function isTextLikeType(base: string): boolean {
  return TEXT_LIKE_TYPES.has(base);
}

function simpleOperandKind(
  tokens: readonly SqlToken[],
  start: number,
  end: number
): 'literal' | 'identifier' | undefined {
  let from = start;
  let to = end;
  while (
    from < to &&
    isSymbol(tokens[from], '(') &&
    matchingDelimiter(tokens, from, '(', ')') === to - 1
  ) {
    from++;
    to--;
  }
  if (from >= to) return undefined;
  if (to - from === 1) {
    const token = tokens[from];
    if (token === undefined) return undefined;
    if (isLiteralToken(token)) return 'literal';
    return isIdentifierToken(token) ? 'identifier' : undefined;
  }
  if (!isIdentifierToken(tokens[from])) return undefined;
  let index = from + 1;
  while (index < to && isSymbol(tokens[index], '.') && isIdentifierToken(tokens[index + 1])) {
    index += 2;
  }
  return index === to ? 'identifier' : undefined;
}

function parseCastChain(
  tokens: readonly SqlToken[],
  start: number
): { end: number; types: CastType[] } | undefined {
  const types: CastType[] = [];
  let index = start;
  while (isSymbol(tokens[index], '::')) {
    const type = skipTypeName(tokens, index + 1);
    if (type === undefined) break;
    types.push(type);
    index = type.end;
  }
  return types.length === 0 ? undefined : { end: index, types };
}

/**
 * Drops casts pg_get_indexdef adds around literals and text-like column expressions (for example
 * `'active'::text` and `((status)::text = 'active'::text)` for a varchar column).
 */
function stripCasts(tokens: readonly SqlToken[]): SqlToken[] {
  const result: SqlToken[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) break;
    result.push(token);
    if (!isSymbol(tokens[index + 1], '::')) continue;
    let operand: 'literal' | 'identifier' | 'expression' | undefined;
    if (isLiteralToken(token)) operand = 'literal';
    else if (isIdentifierToken(token)) operand = 'identifier';
    else if (isSymbol(token, ')')) {
      const open = matchingOpenDelimiter(tokens, index, '(', ')');
      const inside =
        open === undefined ? undefined : simpleOperandKind(tokens, open + 1, index);
      operand = inside ?? 'expression';
    }
    if (operand === undefined) continue;
    const casts = parseCastChain(tokens, index + 1);
    if (casts === undefined) continue;
    const firstType = casts.types[0];
    const strippable =
      operand === 'literal' ||
      (firstType !== undefined && isTextLikeType(firstType.base));
    if (strippable) index = casts.end - 1;
  }
  return result;
}

function stripTableQualifiers(
  tokens: readonly SqlToken[],
  statement: ConcurrentIndexStatement
): SqlToken[] {
  const schema = identifierToken(statement.tableSchema);
  const table = identifierToken(statement.tableName);
  const matches = (token: SqlToken | undefined, name: string): boolean => {
    if (token === undefined || !isIdentifierToken(token)) return false;
    return (token.kind === 'quoted' ? token.value : token.value.toLowerCase()) === name;
  };
  const result: SqlToken[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) break;
    if (
      matches(token, schema) &&
      isSymbol(tokens[index + 1], '.') &&
      matches(tokens[index + 2], table) &&
      isSymbol(tokens[index + 3], '.')
    ) {
      index += 3;
      continue;
    }
    if (
      matches(token, table) &&
      isSymbol(tokens[index + 1], '.') &&
      isIdentifierToken(tokens[index + 2])
    ) {
      index += 1;
      continue;
    }
    result.push(token);
  }
  return result;
}

function identifierToken(name: string): string {
  return name;
}

function convertInOperators(tokens: readonly SqlToken[]): SqlToken[] {
  const result: SqlToken[] = [];
  const symbol = (value: string): SqlToken => ({ kind: 'symbol', value });
  const word = (value: string): SqlToken => ({ kind: 'word', value });
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) break;
    if (isWord(token, 'in') && isSymbol(tokens[index + 1], '(')) {
      const close = matchingDelimiter(tokens, index + 1, '(', ')');
      if (close !== undefined) {
        const negated = isWord(result.at(-1), 'not');
        if (negated) result.pop();
        result.push(
          ...(negated ? [symbol('<>'), word('all')] : [symbol('='), word('any')]),
          symbol('('),
          word('array'),
          symbol('['),
          ...convertInOperators(tokens.slice(index + 2, close)),
          symbol(']'),
          symbol(')')
        );
        index = close;
        continue;
      }
    }
    result.push(token);
  }
  return result;
}

function identifierKey(value: string): string {
  return `i${JSON.stringify(value)}`;
}

function literalKey(token: SqlToken): string {
  if (token.kind === 'string') return `s${JSON.stringify(token.value)}`;
  if (token.kind === 'number') return `n:${token.value}`;
  return `k:${token.kind === 'word' ? token.value : ''}`;
}

type ExprNode =
  | { kind: 'leaf'; prec: number; text: string }
  | { kind: 'call'; prec: number; callee: string; args: ExprNode[] }
  | { kind: 'array'; prec: number; items: ExprNode[] }
  | { kind: 'subscript'; prec: number; target: ExprNode; indexExpr: ExprNode }
  | { kind: 'cast'; prec: number; target: ExprNode; typeText: string }
  | { kind: 'collate'; prec: number; target: ExprNode; collation: string }
  | { kind: 'unary'; prec: number; op: string; operand: ExprNode; spaced: boolean }
  | {
      kind: 'binary';
      prec: number;
      assoc: 'left' | 'right' | 'none';
      op: string;
      left: ExprNode;
      right: ExprNode;
    };

function formatChild(
  child: ExprNode,
  parentPrec: number,
  side: 'left' | 'right',
  parentAssoc: 'left' | 'right' | 'none'
): string {
  const text = formatExpr(child);
  const needsParens =
    child.prec < parentPrec ||
    (child.prec === parentPrec &&
      (side === 'left'
        ? parentAssoc === 'right' || parentAssoc === 'none'
        : parentAssoc === 'left' || parentAssoc === 'none'));
  return needsParens ? `(${text})` : text;
}

function formatExpr(node: ExprNode): string {
  switch (node.kind) {
    case 'leaf':
      return node.text;
    case 'call':
      return `${node.callee}(${node.args.map(formatExpr).join(',')})`;
    case 'array':
      return `array[${node.items.map(formatExpr).join(',')}]`;
    case 'subscript':
      return `${formatChild(node.target, 100, 'left', 'left')}[${formatExpr(node.indexExpr)}]`;
    case 'cast':
      return `${formatChild(node.target, 90, 'left', 'none')}::${node.typeText}`;
    case 'collate':
      return `${formatChild(node.target, 90, 'left', 'none')} collate ${node.collation}`;
    case 'unary': {
      const operand = formatChild(node.operand, node.prec, 'right', 'right');
      return node.spaced ? `${node.op} ${operand}` : `${node.op}${operand}`;
    }
    case 'binary': {
      if (node.op === 'and' || node.op === 'or') {
        const operands: ExprNode[] = [];
        const collect = (child: ExprNode): void => {
          if (child.kind === 'binary' && child.op === node.op) {
            collect(child.left);
            collect(child.right);
            return;
          }
          operands.push(child);
        };
        collect(node);
        return operands
          .map(child => formatChild(child, node.prec, 'left', node.assoc))
          .join(` ${node.op} `);
      }
      const left = formatChild(node.left, node.prec, 'left', node.assoc);
      const right = formatChild(node.right, node.prec, 'right', node.assoc);
      return `${left} ${node.op} ${right}`;
    }
  }
}

function canonicalOperator(operator: string): string {
  switch (operator) {
    case '~~':
      return 'like';
    case '!~~':
      return 'not like';
    case '~~*':
      return 'ilike';
    case '!~~*':
      return 'not ilike';
    default:
      return operator;
  }
}

function operatorPrecedence(operator: string): number {
  switch (canonicalOperator(operator)) {
    case '+':
    case '-':
      return 50;
    case '*':
    case '/':
    case '%':
      return 60;
    case '^':
      return 70;
    case '||':
      return 55;
    case '->':
    case '->>':
    case '#>':
    case '#>>':
      return 75;
    case '=':
    case '<>':
    case '<':
    case '>':
    case '<=':
    case '>=':
    case '~':
    case '~*':
    case '!~':
    case '!~*':
    case 'like':
    case 'not like':
    case 'ilike':
    case 'not ilike':
      return 40;
    default:
      return 42;
  }
}

const NON_INFIX_SYMBOLS = new Set(['(', ')', '[', ']', ',', '.', ';']);

class ExpressionParser {
  private index = 0;

  constructor(private readonly tokens: readonly SqlToken[]) {}

  parse(): ExprNode | undefined {
    try {
      const node = this.parseExpr(0);
      return this.index === this.tokens.length ? node : undefined;
    } catch {
      return undefined;
    }
  }

  private peek(offset = 0): SqlToken | undefined {
    return this.tokens[this.index + offset];
  }

  private next(): SqlToken {
    const token = this.tokens[this.index++];
    if (token === undefined) throw new Error('Unexpected end of expression');
    return token;
  }

  private expectSymbol(value: string): void {
    if (!isSymbol(this.next(), value)) throw new Error(`Expected ${value}`);
  }

  private expectWord(value: string): void {
    if (!isWord(this.next(), value)) throw new Error(`Expected ${value}`);
  }

  private parseName(): string {
    const token = this.next();
    if (!isIdentifierToken(token)) throw new Error('Expected name');
    let name = identifierKey(token.kind === 'quoted' ? token.value : token.value);
    while (isSymbol(this.peek(), '.') && isIdentifierToken(this.peek(1))) {
      this.next();
      const part = this.next();
      name += `.${identifierKey(part.kind === 'quoted' ? part.value : part.value)}`;
    }
    return name;
  }

  private parseList(closing: string): ExprNode[] {
    if (isSymbol(this.peek(), closing)) {
      this.next();
      return [];
    }
    const items: ExprNode[] = [];
    for (;;) {
      items.push(this.parseExpr(0));
      if (isSymbol(this.peek(), ',')) {
        this.next();
        continue;
      }
      this.expectSymbol(closing);
      return items;
    }
  }

  private parsePrefix(): ExprNode {
    const token = this.next();
    if (isWord(token, 'not')) {
      return {
        kind: 'unary',
        prec: 30,
        op: 'not',
        operand: this.parseExpr(30),
        spaced: true,
      };
    }
    if (isSymbol(token, '+') || isSymbol(token, '-')) {
      return {
        kind: 'unary',
        prec: 80,
        op: token.value,
        operand: this.parseExpr(80),
        spaced: false,
      };
    }
    if (isSymbol(token, '(')) {
      const expr = this.parseExpr(0);
      this.expectSymbol(')');
      return expr;
    }
    if (isWord(token, 'array') && isSymbol(this.peek(), '[')) {
      this.next();
      return { kind: 'array', prec: 100, items: this.parseList(']') };
    }
    if (
      (isWord(token, 'any') || isWord(token, 'all') || isWord(token, 'some')) &&
      isSymbol(this.peek(), '(')
    ) {
      this.next();
      return {
        kind: 'call',
        prec: 100,
        callee: identifierKey(token.value),
        args: this.parseList(')'),
      };
    }
    if (isWord(token, 'cast') && isSymbol(this.peek(), '(')) {
      const open = this.index;
      const close = matchingDelimiter(this.tokens, open, '(', ')');
      if (close === undefined) throw new Error('Unclosed CAST');
      let asIndex = -1;
      let depth = 0;
      for (let index = open + 1; index < close; index++) {
        if (isSymbol(this.tokens[index], '(')) depth++;
        else if (isSymbol(this.tokens[index], ')')) depth--;
        else if (depth === 0 && isWord(this.tokens[index], 'as')) {
          asIndex = index;
          break;
        }
      }
      if (asIndex === -1) throw new Error('CAST without AS');
      const inner = new ExpressionParser(this.tokens.slice(open + 1, asIndex)).parse();
      if (inner === undefined) throw new Error('Invalid CAST expression');
      const type = skipTypeName(this.tokens, asIndex + 1);
      if (type === undefined || type.end !== close) throw new Error('Invalid CAST type');
      this.index = close + 1;
      return { kind: 'cast', prec: 90, target: inner, typeText: type.text };
    }
    if (isLiteralToken(token) || token.kind === 'string' || token.kind === 'number') {
      return { kind: 'leaf', prec: 100, text: literalKey(token) };
    }
    if (isIdentifierToken(token)) {
      const name = identifierKey(token.kind === 'quoted' ? token.value : token.value);
      let qualified = name;
      let index = this.index;
      while (
        isSymbol(this.tokens[index], '.') &&
        isIdentifierToken(this.tokens[index + 1])
      ) {
        const part = this.tokens[index + 1];
        if (part === undefined) break;
        qualified += `.${identifierKey(part.kind === 'quoted' ? part.value : part.value)}`;
        index += 2;
      }
      this.index = index;
      if (isSymbol(this.peek(), '(')) {
        this.next();
        return { kind: 'call', prec: 100, callee: qualified, args: this.parseList(')') };
      }
      return { kind: 'leaf', prec: 100, text: qualified };
    }
    throw new Error('Unexpected token');
  }

  private parseIs(left: ExprNode): ExprNode {
    let negated = false;
    if (isWord(this.peek(), 'not')) {
      this.next();
      negated = true;
    }
    const token = this.next();
    if (isWord(token, 'distinct')) {
      this.expectWord('from');
      return {
        kind: 'binary',
        prec: 40,
        assoc: 'none',
        op: `is${negated ? ' not' : ''} distinct from`,
        left,
        right: this.parseExpr(41),
      };
    }
    if (
      isWord(token, 'null') ||
      isWord(token, 'true') ||
      isWord(token, 'false') ||
      isWord(token, 'unknown')
    ) {
      return {
        kind: 'binary',
        prec: 40,
        assoc: 'none',
        op: `is${negated ? ' not' : ''} ${token.value}`,
        left,
        right: { kind: 'leaf', prec: 100, text: `k:${token.value}` },
      };
    }
    throw new Error('Unsupported IS clause');
  }

  private parseBetween(left: ExprNode, negated: boolean): ExprNode {
    if (isWord(this.peek(), 'symmetric') || isWord(this.peek(), 'asymmetric')) {
      throw new Error('Unsupported symmetric BETWEEN');
    }
    const low = this.parseExpr(41);
    this.expectWord('and');
    const high = this.parseExpr(41);
    const first: ExprNode = {
      kind: 'binary',
      prec: 40,
      assoc: 'none',
      op: negated ? '<' : '>=',
      left,
      right: low,
    };
    const second: ExprNode = {
      kind: 'binary',
      prec: 40,
      assoc: 'none',
      op: negated ? '>' : '<=',
      left,
      right: high,
    };
    return {
      kind: 'binary',
      prec: negated ? 10 : 20,
      assoc: 'left',
      op: negated ? 'or' : 'and',
      left: first,
      right: second,
    };
  }

  private parsePattern(left: ExprNode, operator: string): ExprNode {
    if (operator.endsWith('similar') && isWord(this.peek(), 'to')) this.next();
    let right = this.parseExpr(41);
    if (isWord(this.peek(), 'escape')) {
      this.next();
      const escape = this.parseExpr(41);
      right = {
        kind: 'binary',
        prec: 41,
        assoc: 'none',
        op: 'escape',
        left: right,
        right: escape,
      };
    }
    return { kind: 'binary', prec: 40, assoc: 'none', op: operator, left, right };
  }

  private parseExpr(minPrec: number): ExprNode {
    let left = this.parsePrefix();
    for (;;) {
      const token = this.peek();
      if (token === undefined) break;
      if (isSymbol(token, '::')) {
        if (90 < minPrec) break;
        const type = skipTypeName(this.tokens, this.index + 1);
        if (type === undefined) throw new Error('Invalid cast');
        this.index = type.end;
        left = { kind: 'cast', prec: 90, target: left, typeText: type.text };
        continue;
      }
      if (isSymbol(token, '[')) {
        if (100 < minPrec) break;
        this.next();
        const indexExpr = this.parseExpr(0);
        this.expectSymbol(']');
        left = { kind: 'subscript', prec: 100, target: left, indexExpr };
        continue;
      }
      if (isWord(token, 'collate')) {
        if (90 < minPrec) break;
        this.next();
        left = { kind: 'collate', prec: 90, target: left, collation: this.parseName() };
        continue;
      }
      if (isWord(token, 'is')) {
        if (40 < minPrec) break;
        this.next();
        left = this.parseIs(left);
        continue;
      }
      if (isWord(token, 'between')) {
        if (40 < minPrec) break;
        this.next();
        left = this.parseBetween(left, false);
        continue;
      }
      if (
        isWord(token, 'not') &&
        (isWord(this.peek(1), 'between') ||
          isWord(this.peek(1), 'like') ||
          isWord(this.peek(1), 'ilike') ||
          isWord(this.peek(1), 'similar'))
      ) {
        if (40 < minPrec) break;
        this.next();
        const pattern = this.next();
        left = isWord(pattern, 'between')
          ? this.parseBetween(left, true)
          : this.parsePattern(left, `not ${pattern.kind === 'word' ? pattern.value : ''}`);
        continue;
      }
      if (
        isWord(token, 'like') ||
        isWord(token, 'ilike') ||
        isWord(token, 'similar') ||
        isWord(token, 'overlaps')
      ) {
        if (40 < minPrec) break;
        this.next();
        left = this.parsePattern(left, token.kind === 'word' ? token.value : '');
        continue;
      }
      if (isWord(token, 'and') || isWord(token, 'or')) {
        const prec = isWord(token, 'and') ? 20 : 10;
        if (prec < minPrec) break;
        this.next();
        left = {
          kind: 'binary',
          prec,
          assoc: 'left',
          op: token.kind === 'word' ? token.value : '',
          left,
          right: this.parseExpr(prec + 1),
        };
        continue;
      }
      if (token.kind === 'symbol' && !NON_INFIX_SYMBOLS.has(token.value)) {
        const operator = canonicalOperator(token.value);
        const prec = operatorPrecedence(operator);
        if (prec < minPrec) break;
        this.next();
        const assoc = prec === 40 ? 'none' : 'left';
        left = {
          kind: 'binary',
          prec,
          assoc,
          op: operator,
          left,
          right: this.parseExpr(prec + 1),
        };
        continue;
      }
      break;
    }
    return left;
  }
}

function predicateFallback(tokens: readonly SqlToken[]): string {
  return tokens
    .map(token => {
      if (token.kind === 'word') return `w:${token.value}`;
      if (token.kind === 'quoted') return `q:${token.value}`;
      if (token.kind === 'string') return `s:${JSON.stringify(token.value)}`;
      if (token.kind === 'number') return `n:${token.value}`;
      return `t:${token.value}`;
    })
    .join(' ');
}

function normalizePredicate(
  input: readonly SqlToken[],
  statement: ConcurrentIndexStatement
): string {
  const tokens = convertInOperators(stripTableQualifiers(stripCasts(input), statement));
  const parsed = new ExpressionParser(tokens).parse();
  return parsed === undefined ? predicateFallback(tokens) : formatExpr(parsed);
}

function headTokenKey(token: SqlToken): string {
  if (token.kind === 'word' || token.kind === 'quoted') {
    return identifierKey(token.value);
  }
  if (token.kind === 'string') return `s:${JSON.stringify(token.value)}`;
  if (token.kind === 'number') return `n:${token.value}`;
  return `t:${token.value}`;
}

function splitTopLevel(tokens: readonly SqlToken[], separator: string): SqlToken[][] {
  const parts: SqlToken[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isSymbol(token, '(') || isSymbol(token, '[')) depth++;
    else if (isSymbol(token, ')') || isSymbol(token, ']')) depth--;
    if (depth === 0 && isSymbol(token, separator)) parts.push([]);
    else {
      const current = parts[parts.length - 1];
      if (current !== undefined) current.push(token);
    }
  }
  return parts;
}

function normalizeIndexItem(
  input: readonly SqlToken[],
  statement: ConcurrentIndexStatement
): string {
  const tokens = stripTableQualifiers(stripCasts(input), statement);
  const parsed = new ExpressionParser(tokens).parse();
  return parsed === undefined ? tokens.map(headTokenKey).join(' ') : formatExpr(parsed);
}

function normalizeHead(
  input: readonly SqlToken[],
  statement: ConcurrentIndexStatement
): string {
  const tokens = [...input];
  let columnOpen = -1;
  for (let index = 0; index < tokens.length; index++) {
    if (!isWord(tokens[index], 'on')) continue;
    let position = index + 1;
    if (isWord(tokens[position], 'only')) position++;
    if (!isNameToken(tokens[position])) break;
    let nameEnd = position + 1;
    while (isSymbol(tokens[nameEnd], '.') && isNameToken(tokens[nameEnd + 1])) nameEnd += 2;
    if (nameEnd - position > 1) {
      const tableName = tokens[nameEnd - 1];
      if (tableName !== undefined) tokens.splice(position, nameEnd - position, tableName);
    }
    for (let next = position + 1; next < tokens.length; next++) {
      if (isSymbol(tokens[next], '(')) {
        columnOpen = next;
        break;
      }
    }
    break;
  }
  if (columnOpen === -1) return tokens.map(headTokenKey).join(' ');
  const columnClose = matchingDelimiter(tokens, columnOpen, '(', ')');
  if (columnClose === undefined) return tokens.map(headTokenKey).join(' ');
  const prefix = tokens.slice(0, columnOpen).map(headTokenKey).join(' ');
  const columns = splitTopLevel(tokens.slice(columnOpen + 1, columnClose), ',').map(item =>
    normalizeIndexItem(item, statement)
  );
  const suffix = tokens.slice(columnClose + 1).map(headTokenKey).join(' ');
  const columnList = `(${columns.join(',')})`;
  return suffix ? `${prefix} ${columnList} ${suffix}` : `${prefix} ${columnList}`;
}

function findTopLevelWord(
  tokens: readonly SqlToken[],
  value: string,
  start: number
): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    if (isSymbol(tokens[index], '(') || isSymbol(tokens[index], '[')) depth++;
    else if (isSymbol(tokens[index], ')') || isSymbol(tokens[index], ']')) depth--;
    else if (depth === 0 && isWord(tokens[index], value)) return index;
  }
  return -1;
}

function normalizeIndexDefinition(
  sql: string,
  statement: ConcurrentIndexStatement,
  migration: boolean
): string {
  const tokens = sqlTokens(sql);
  if (isSymbol(tokens.at(-1), ';')) tokens.pop();
  const indexPosition = tokens.findIndex(token => isWord(token, 'index'));
  if (indexPosition !== -1 && migration && isWord(tokens[indexPosition + 1], 'concurrently')) {
    tokens.splice(indexPosition + 1, 1);
  }
  const onPosition = findTopLevelWord(tokens, 'on', Math.max(indexPosition + 2, 0));
  if (onPosition !== -1) {
    let position = onPosition + 1;
    if (isWord(tokens[position], 'only')) position++;
    if (isNameToken(tokens[position])) {
      position++;
      while (isSymbol(tokens[position], '.') && isNameToken(tokens[position + 1])) position += 2;
      if (isSymbol(tokens[position], '(')) {
        tokens.splice(
          position,
          0,
          { kind: 'word', value: 'using' },
          { kind: 'word', value: 'btree' }
        );
      }
    }
  }
  const wherePosition = findTopLevelWord(tokens, 'where', Math.max(onPosition + 1, 0));
  const headTokens = tokens.slice(0, wherePosition === -1 ? tokens.length : wherePosition);
  const predicateTokens = wherePosition === -1 ? [] : tokens.slice(wherePosition + 1);
  const head = normalizeHead(headTokens, statement);
  if (predicateTokens.length === 0) return head;
  return `${head} where ${normalizePredicate(predicateTokens, statement)}`;
}

function sameIndexDefinition(
  definition: string | undefined,
  statement: ConcurrentIndexStatement
): boolean {
  return (
    definition !== undefined &&
    normalizeIndexDefinition(definition, statement, false) ===
      normalizeIndexDefinition(statement.text, statement, true)
  );
}

async function concurrentIndexState(
  client: pg.Client,
  statement: ConcurrentIndexStatement
): Promise<ConcurrentIndexState | undefined> {
  const { rows } = await client.query<ConcurrentIndexState>(
    `SELECT i.indisvalid AS valid,
            pg_catalog.pg_get_indexdef(index_class.oid) AS definition
     FROM pg_catalog.pg_index AS i
     JOIN pg_catalog.pg_class AS index_class ON index_class.oid = i.indexrelid
     JOIN pg_catalog.pg_namespace AS index_namespace ON index_namespace.oid = index_class.relnamespace
     JOIN pg_catalog.pg_class AS table_class ON table_class.oid = i.indrelid
     JOIN pg_catalog.pg_namespace AS table_namespace ON table_namespace.oid = table_class.relnamespace
     WHERE index_namespace.nspname = $1 AND index_class.relname = $2
       AND table_namespace.nspname = $3 AND table_class.relname = $4`,
    [statement.indexSchema, statement.indexName, statement.tableSchema, statement.tableName]
  );
  return rows[0];
}

async function applyConcurrentIndexMigration(
  client: pg.Client,
  statements: readonly ConcurrentIndexStatement[]
): Promise<void> {
  let failure: unknown;
  let failed = false;
  try {
    await client.query('SET ROLE uts_owner');
    // Concurrent index builds may wait indefinitely for competing transactions.
    await client.query('SET statement_timeout = 0');
    await client.query('SET lock_timeout = 0');
    const existing = new Map<ConcurrentIndexStatement, ConcurrentIndexState | undefined>();
    for (const statement of statements) {
      const state = await concurrentIndexState(client, statement);
      if (state?.valid && !sameIndexDefinition(state.definition, statement)) {
        throw new MigrationStateError(
          `Existing concurrent index ${statement.indexSchema}.${statement.indexName} does not match the migration`
        );
      }
      existing.set(statement, state);
    }
    for (const statement of statements) {
      const state = existing.get(statement);
      if (state?.valid) continue;
      if (state !== undefined) {
        await client.query({
          text: `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(statement.indexSchema)}.${quoteIdentifier(statement.indexName)}`,
          queryMode: 'extended',
        });
      }
      await client.query({ text: statement.text, queryMode: 'extended' });
    }
    for (const statement of statements) {
      if ((await concurrentIndexState(client, statement))?.valid !== true) {
        throw new MigrationStateError(
          `Concurrent index ${statement.indexSchema}.${statement.indexName} is not valid`
        );
      }
    }
  } catch (error) {
    failure = error;
    failed = true;
  }
  let cleanupFailure: unknown;
  let cleanupFailed = false;
  for (const reset of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
    try {
      await client.query(reset);
    } catch (error) {
      if (!cleanupFailed) {
        cleanupFailure = error;
        cleanupFailed = true;
      }
    }
  }
  if (failed) throw failure;
  if (cleanupFailed) throw cleanupFailure;
}

async function recordMigration(client: pg.Client, migration: Migration): Promise<void> {
  await client.query('BEGIN');
  try {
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
        ? parseDrizzleMigration(migration.sql)
        : undefined;
      if (plan?.mode === 'concurrent') {
        await applyConcurrentIndexMigration(client, plan.statements);
        assertWithinWindow(lockDeadline);
        // Record only after every concurrent index is valid, in its own short transaction.
        await recordMigration(client, migration);
        continue;
      }
      await client.query('BEGIN');
      try {
        assertWithinWindow(lockDeadline);
        if (plan?.mode === 'transactional') {
          await applyDrizzleMigration(client, plan.statements);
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
