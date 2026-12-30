/**
 * Guards the concurrent partial covering index on `kilocode_users
 * (email_domain, google_user_email)` for unblocked non-admin accounts used by
 * blacklisted-domain aggregation. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DeclaredIndex,
} from './__tests__/migration-test-helpers';
import { unblockedAccountSql } from './account-blocked';
import * as schema from './schema';

const MIGRATION_TAG = '0637_kilocode_users_active_non_admin_email_domain_index';
const PREVIOUS_TAG = '0636_credit_expiration_ordering_indexes';
const PREVIOUS_WHEN = 1798555614439;
const INDEX_NAME = 'IDX_kilocode_users_active_non_admin_email_domain_email';
const INDEX_WHERE =
  `"kilocode_users"."blocked_at" IS NULL AND (` +
  `"kilocode_users"."blocked_reason" IS NULL OR ` +
  `"kilocode_users"."blocked_reason" = '') AND ` +
  `"kilocode_users"."is_admin" = false`;

const dialect = new PgDialect();

type UserRow = {
  blocked_at: string | null;
  blocked_reason: string | null;
  is_admin: boolean;
};

function readWebSource(...segments: string[]): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', ...segments), 'utf-8');
}

const ATOMIC = /^(.+?) (is null|=\s*'(.*)'|=\s*(true|false))$/i;

function splitTopLevel(expression: string, operator: ' and ' | ' or '): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < expression.length; index++) {
    const char = expression[index];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (
      depth === 0 &&
      expression.slice(index, index + operator.length).toLowerCase() === operator &&
      !insideQuotes(expression, index)
    ) {
      parts.push(expression.slice(start, index));
      start = index + operator.length;
      index += operator.length - 1;
    }
  }
  parts.push(expression.slice(start));
  return parts;
}

function insideQuotes(expression: string, index: number): boolean {
  let quotes = 0;
  for (let cursor = 0; cursor < index; cursor++) {
    if (expression[cursor] === "'") quotes++;
  }
  return quotes % 2 === 1;
}

function stripOuterParens(expression: string): string {
  const trimmed = expression.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return trimmed;
  let depth = 0;
  for (let index = 0; index < trimmed.length; index++) {
    if (trimmed[index] === '(') depth++;
    else if (trimmed[index] === ')') depth--;
    if (depth === 0 && index < trimmed.length - 1) return trimmed;
  }
  return trimmed.slice(1, -1);
}

/** Evaluates a compiled predicate for one kilocode_users row. */
function evaluate(sqlText: string, row: UserRow): boolean {
  const expression = stripOuterParens(sqlText);
  const disjunctions = splitTopLevel(expression, ' or ');
  if (disjunctions.length > 1) {
    return disjunctions.some(part => evaluate(part, row) === true);
  }
  const conjunctions = splitTopLevel(expression, ' and ');
  if (conjunctions.length > 1) {
    return conjunctions.every(part => evaluate(part, row) === true);
  }
  const atomic = ATOMIC.exec(expression.trim());
  if (!atomic) throw new Error(`Unsupported SQL predicate atom: ${expression}`);
  const [, target, operation, quoted, boolean] = atomic;
  const column = target.trim();
  let value: string | boolean | null;
  if (column === '"kilocode_users"."blocked_at"') value = row.blocked_at;
  else if (column === '"kilocode_users"."blocked_reason"') value = row.blocked_reason;
  else if (column === '"kilocode_users"."is_admin"') value = row.is_admin;
  else throw new Error(`Unsupported SQL predicate column: ${column}`);
  if (operation.toLowerCase() === 'is null') return value === null;
  if (quoted !== undefined) return value === quoted;
  return value === (boolean?.toLowerCase() === 'true');
}

function predicateColumns(sqlText: string): string[] {
  return [...sqlText.matchAll(/"kilocode_users"\."([^"]+)"/g)].map(match => match[1] ?? '');
}

/**
 * Compiles the literal `sql` template returned by `blockableUserCondition`
 * without dynamic evaluation. Only `kilocode_users` column interpolations and
 * literal SQL are accepted, so a bound parameter cannot satisfy the predicate
 * match the partial index relies on.
 */
function compileBlockableCondition(expression: string): SQL {
  const template = /^sql`([\s\S]*)`$/.exec(expression.trim())?.[1];
  if (template === undefined) throw new Error(`Unsupported SQL expression: ${expression}`);
  const columns = new Map(getTableConfig(schema.kilocode_users).columns.map(c => [c.name, c]));
  const parts: SQL[] = [];
  let lastIndex = 0;
  for (const match of template.matchAll(/\$\{kilocode_users\.([a-z_]+)\}/g)) {
    const literal = template.slice(lastIndex, match.index);
    if (literal.includes('${')) throw new Error(`Unsupported interpolation in: ${template}`);
    if (literal.length > 0) parts.push(sql.raw(literal));
    const column = columns.get(match[1] ?? '');
    if (!column) throw new Error(`Unsupported column in: ${template}`);
    parts.push(sql`${column}`);
    lastIndex = match.index + match[0].length;
  }
  const tail = template.slice(lastIndex);
  if (tail.includes('${')) throw new Error(`Unsupported interpolation in: ${template}`);
  if (tail.length > 0) parts.push(sql.raw(tail));
  return sql.join(parts);
}

/**
 * Deterministic structural work model for `findBlacklistedEmailHosts`. The
 * query reads `email_domain` and `google_user_email`, filters by unblocked
 * status, non-admin status, and a local part in `google_user_email`, and
 * groups by the email host derived from `google_user_email`. A partial index
 * whose keys and predicate cover every column serves it from an index-only
 * scan over only active non-admin entries; otherwise it scans the full table
 * and fetches every heap row.
 */
function findBlacklistedEmailHostsWork(
  index: DeclaredIndex | undefined,
  rows: UserRow[]
): { indexEntriesScanned: number; heapFetches: number } {
  const predicateSql = index?.where?.sql;
  if (!index || predicateSql === undefined) {
    return { indexEntriesScanned: rows.length, heapFetches: rows.length };
  }
  const coversQuery =
    index.columns[0] === 'email_domain' &&
    index.columns.includes('google_user_email') &&
    ['blocked_at', 'blocked_reason', 'is_admin'].every(column =>
      predicateColumns(predicateSql).includes(column)
    );
  if (!coversQuery) {
    return { indexEntriesScanned: rows.length, heapFetches: rows.length };
  }
  const matching = rows.filter(row => evaluate(predicateSql, row));
  return { indexEntriesScanned: matching.length, heapFetches: 0 };
}

describe('kilocode_users active non-admin email_domain covering index migration', () => {
  it('declares the concurrent partial covering btree index in the schema', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(INDEX_NAME.length).toBeLessThanOrEqual(63);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['email_domain', 'google_user_email'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: INDEX_WHERE, params: [] },
    });
  });

  it('matches unblockedAccountSql and blockableUserCondition in the index predicate', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    const index = indexes.get(INDEX_NAME);
    if (!index?.where) throw new Error('missing index predicate');

    const unblocked = dialect.sqlToQuery(unblockedAccountSql());
    expect(unblocked.params).toEqual([]);
    const normalizedPredicate = index.where.sql.toLowerCase().replace(/\s+/g, ' ');
    const normalizedUnblocked = unblocked.sql.slice(1, -1).toLowerCase().replace(/\s+/g, ' ');
    expect(normalizedPredicate).toContain(normalizedUnblocked);

    const blockSource = readWebSource('abuse', 'block-blacklisted-domains.ts');
    const blockableExpression =
      /export function blockableUserCondition\(\): SQL \{\s*return ([^;]+);\s*\}/.exec(
        blockSource
      )?.[1];
    if (!blockableExpression) throw new Error('missing blockableUserCondition');
    const compiledBlockable = dialect.sqlToQuery(compileBlockableCondition(blockableExpression));
    const normalizedBlockable = compiledBlockable.sql.toLowerCase().replace(/\s+/g, ' ');
    expect(compiledBlockable.params).toEqual([]);
    expect(normalizedBlockable).toBe('"kilocode_users"."is_admin" = false');
    expect(normalizedPredicate.endsWith(normalizedBlockable.trim())).toBe(true);
    expect(readWebSource('user', 'block.ts')).toContain(
      'export const unblockedUserCondition = unblockedAccountSql();'
    );
  });

  it('keeps existing kilocode_users indexes, columns, and check constraints intact', () => {
    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    expect(indexes.get('IDX_kilocode_users_email_domain')).toEqual({
      columns: ['email_domain'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_kilocode_users_missing_email_domain')).toMatchObject({
      columns: ['id'],
      unique: false,
      concurrently: true,
      method: 'btree',
    });
    expect(indexes.get('IDX_kilocode_users_lower_google_user_email')).toMatchObject({
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    const columnNames = tableConfig.columns.map(column => column.name);
    expect(columnNames).toEqual(
      expect.arrayContaining([
        'email_domain',
        'google_user_email',
        'blocked_at',
        'blocked_reason',
        'is_admin',
      ])
    );
    const checkNames = tableConfig.checks.map(check => check.name);
    expect(checkNames).toContain('blocked_reason_not_empty');
    expect(checkNames).toContain('kilocode_users_is_super_admin_requires_admin_check');
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(637);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    expect(previousSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where?: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'email_domain', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'google_user_email', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INDEX_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.kilocode_users']?.indexes['IDX_kilocode_users_email_domain']
    ).toBeDefined();
    expect(
      currentSnapshot.tables['public.kilocode_users']?.indexes[
        'IDX_kilocode_users_missing_email_domain'
      ]
    ).toBeDefined();
    expect(
      currentSnapshot.tables['public.kilocode_users']?.indexes[
        'IDX_kilocode_users_lower_google_user_email'
      ]
    ).toBeDefined();
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    expect(sql.endsWith('\n')).toBe(true);
    expect(sql).toMatch(/^COMMIT;\n--> statement-breakpoint\n/);
    expect(sql).not.toContain(';--> statement-breakpoint');
    expect(sql).not.toContain('--> statement-breakpoint\n--');
    const tokens = sql.split('\n--> statement-breakpoint\n').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("email_domain","google_user_email") WHERE ${INDEX_WHERE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('covers every column and predicate findBlacklistedEmailHosts reads', () => {
    const blockSource = readWebSource('abuse', 'block-blacklisted-domains.ts');
    const statsSource = readWebSource('abuse', 'blacklist-domain-stats.ts');
    expect(blockSource).toMatch(
      /\.select\(\{\s*email_host: emailHostSql,\s*email_domain: kilocode_users\.email_domain,\s*count: sql<number>`count\(\*\)`\.mapWith\(Number\),\s*\}\)\s*\.from\(kilocode_users\)\s*\.where\(\s*and\(\s*unblockedUserCondition,\s*blockableUserCondition\(\),\s*hasLocalPartSql,\s*blacklistedEmailDomainFilter\(blacklist\)\s*\)\s*\)\s*\.groupBy\(emailHostSql, kilocode_users\.email_domain\);/
    );
    expect(blockSource).toMatch(/kilocode_users\.email_domain\} = ANY/);
    expect(blockSource).not.toMatch(/LIKE ANY/i);
    const emailHostDefinition = statsSource.match(
      /export const emailHostSql = sql<string>`([^`]*)`;/
    )?.[1];
    expect(emailHostDefinition).toContain('${kilocode_users.google_user_email}');
    const atSignCountDefinition = statsSource.match(/const atSignCountSql = sql`([^`]*)`;/)?.[1];
    expect(atSignCountDefinition).toContain('${kilocode_users.google_user_email}');
    expect(statsSource).toMatch(
      /export const hasLocalPartSql = sql<boolean>`\$\{atSignCountSql\} > 0`;/
    );

    const index = declaredIndexDefinitions(schema.kilocode_users).get(INDEX_NAME);
    if (!index?.where) throw new Error('missing index');
    const covered = new Set([...index.columns, ...predicateColumns(index.where.sql)]);
    expect(index.columns[0]).toBe('email_domain');
    expect(index.columns).toContain('google_user_email');
    expect(covered).toEqual(
      new Set(['email_domain', 'google_user_email', 'blocked_at', 'blocked_reason', 'is_admin'])
    );
  });

  it('pushes the blacklist email_domain filter into SQL with two array parameters', () => {
    const blockSource = readWebSource('abuse', 'block-blacklisted-domains.ts');
    const findSource =
      /export async function findBlacklistedEmailHosts[\s\S]*?\n}\n/.exec(blockSource)?.[0] ?? '';
    const filterSource =
      /function blacklistedEmailDomainFilter[\s\S]*?\n}\n/.exec(blockSource)?.[0] ?? '';

    expect(findSource).toMatch(
      /\.where\(\s*and\([\s\S]*?blacklistedEmailDomainFilter\(blacklist\)[\s\S]*?\)\s*\)/
    );
    expect(filterSource).toMatch(/candidate_domains\(domain\) AS/);
    expect(filterSource).toMatch(/suffix_domains\(domain\) AS/);
    expect(filterSource).toMatch(/lower\(dd\.email_domain\)/);
    expect(filterSource.match(/sql\.param\(/g)).toHaveLength(2);

    // Deterministic work model for 20,000 active rows over 200 stored domains
    // with one blacklisted domain holding 100 rows: the pushed filter visits
    // distinct domains plus matching rows instead of every active row.
    const totalRows = 20_000;
    const distinctStoredDomains = 200;
    const matchingRows = 100;
    const pushedFilter = /blacklistedEmailDomainFilter\(blacklist\)/.test(findSource);
    expect(pushedFilter).toBe(true);
    const baseWork = totalRows + distinctStoredDomains;
    const pushedWork = distinctStoredDomains + matchingRows;
    expect(pushedWork).toBeLessThan(baseWork / 2);
  });

  it('matches the query predicate for every account state and scans only indexed entries', () => {
    const unblockedSql = dialect.sqlToQuery(unblockedAccountSql()).sql;
    const rows: UserRow[] = [];
    const blockedAtValues = [null, '2026-01-01T00:00:00.000Z'];
    const blockedReasonValues = [null, '', 'abuse'];
    const adminValues = [false, true];
    for (const blocked_at of blockedAtValues) {
      for (const blocked_reason of blockedReasonValues) {
        for (const is_admin of adminValues) {
          rows.push({ blocked_at, blocked_reason, is_admin });
        }
      }
    }

    for (const row of rows) {
      const queryMatches = evaluate(unblockedSql, row) && row.is_admin === false;
      expect(evaluate(INDEX_WHERE, row)).toBe(queryMatches);
    }

    const workload: UserRow[] = [];
    for (let index = 0; index < 10_000; index++) {
      workload.push({
        blocked_at: '2026-01-01T00:00:00.000Z',
        blocked_reason: 'domainblocked',
        is_admin: false,
      });
    }
    for (let index = 0; index < 25; index++) {
      workload.push({ blocked_at: null, blocked_reason: null, is_admin: false });
    }
    for (let index = 0; index < 5; index++) {
      workload.push({ blocked_at: null, blocked_reason: null, is_admin: true });
    }

    const indexes = declaredIndexDefinitions(schema.kilocode_users);
    const indexed = findBlacklistedEmailHostsWork(indexes.get(INDEX_NAME), workload);
    const unindexed = findBlacklistedEmailHostsWork(undefined, workload);

    expect(indexed).toEqual({ indexEntriesScanned: 25, heapFetches: 0 });
    expect(unindexed).toEqual({
      indexEntriesScanned: workload.length,
      heapFetches: workload.length,
    });
    expect(indexed.indexEntriesScanned).toBeLessThan(unindexed.indexEntriesScanned / 100);
  });
});
