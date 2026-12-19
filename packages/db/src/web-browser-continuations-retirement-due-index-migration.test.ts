/**
 * Guards the concurrent partial expression B-tree index on `web_browser_continuations`:
 * `idx_web_browser_continuations_retirement_due` on
 * `(("facts"->>'environment'), ("facts"->>'retryAt'), "expires_at")`
 * `WHERE starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:')`.
 * The UTS browser retirement reconciliation cron claims due receipts with that exact
 * predicate and orders by `facts->>'retryAt'`; without the index it scans non-retirement
 * continuations and sorts before applying `LIMIT 12 FOR UPDATE SKIP LOCKED`.
 * Like `migration-journal.test.ts` this reads generated files and schema definitions only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0535_web_browser_continuations_retirement_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';
const PREDICATE = `starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:')`;

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently ?? false,
        method,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

type ContinuationRow = {
  proof_hash: string;
  environment: string;
  retry_at: string;
  expires_at: string;
};

function hasRetirementIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(INDEX_NAME);
  return (
    index !== undefined &&
    index.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.columns.length === 3 &&
    index.columns[0] === `("facts"->>'environment')` &&
    index.columns[1] === `("facts"->>'retryAt')` &&
    index.columns[2] === 'expires_at' &&
    index.where !== null &&
    index.where.sql === PREDICATE &&
    index.where.params.length === 0
  );
}

/**
 * Deterministic structural work model for one reconciliation claim. A matching
 * partial expression index restricts the scan to retirement receipts for the
 * environment and returns them in retryAt order without a heap scan of normal
 * browser continuation rows. Without the index the whole table is visited and
 * sorted before the LIMIT.
 */
function claimWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ContinuationRow[],
  environment: string,
  nowIso: string
): number {
  const matching = rows.filter(
    row =>
      row.proof_hash.startsWith('uts-session-retirement:') &&
      row.environment === environment &&
      row.expires_at > nowIso &&
      row.retry_at <= nowIso
  ).length;
  return hasRetirementIndex(indexes) ? matching : rows.length + matching;
}

describe('web_browser_continuations retirement_due index migration', () => {
  it('declares the concurrent partial expression btree index', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [`("facts"->>'environment')`, `("facts"->>'retryAt')`, 'expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: PREDICATE, params: [] },
    });
  });

  it('keeps every existing column, primary key, foreign key, and index unchanged', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect(indexes.get('idx_web_browser_continuations_binding')).toEqual({
      columns: ['binding_hash'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_captcha_guid')).toEqual({
      columns: ['captcha_guid'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const tableConfig = getTableConfig(schema.web_browser_continuations);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'proof_hash',
      'binding_hash',
      'generation',
      'kind',
      'user_id',
      'captcha_guid',
      'facts',
      'expires_at',
    ]);
    expect(tableConfig.columns.find(column => column.name === 'proof_hash')?.primary).toBe(true);
    expect(tableConfig.foreignKeys).toHaveLength(1);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(535);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0534_cli_session_retirements_erase_null_tree_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.web_browser_continuations']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [
          {
            expression: `("facts"->>'environment')`,
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          {
            expression: `("facts"->>'retryAt')`,
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        ],
        isUnique: false,
        where: PREDICATE,
        concurrently: true,
        method: 'btree',
        with: {},
      }
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_browser_continuations" USING btree (("facts"->>'environment'),("facts"->>'retryAt'),"expires_at") WHERE ${PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('scans only due retirement rows instead of all continuations', () => {
    const nowIso = '2026-01-01T00:00:00.000Z';
    const normalRows: ContinuationRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      proof_hash: `browser-proof-${index}`,
      environment: 'production',
      retry_at: '2025-01-01T00:00:00.000Z',
      expires_at: '2027-01-01T00:00:00.000Z',
    }));
    const rows: ContinuationRow[] = [
      ...normalRows,
      {
        proof_hash: 'uts-session-retirement:due-1',
        environment: 'production',
        retry_at: '2025-12-01T00:00:00.000Z',
        expires_at: '2027-01-01T00:00:00.000Z',
      },
      {
        proof_hash: 'uts-session-retirement:due-2',
        environment: 'production',
        retry_at: '2025-12-02T00:00:00.000Z',
        expires_at: '2027-01-01T00:00:00.000Z',
      },
      {
        proof_hash: 'uts-session-retirement:future',
        environment: 'production',
        retry_at: '2026-06-01T00:00:00.000Z',
        expires_at: '2027-01-01T00:00:00.000Z',
      },
      {
        proof_hash: 'uts-session-retirement:other-env',
        environment: 'development',
        retry_at: '2025-12-01T00:00:00.000Z',
        expires_at: '2027-01-01T00:00:00.000Z',
      },
      {
        proof_hash: 'uts-session-retirement:expired',
        environment: 'production',
        retry_at: '2025-12-01T00:00:00.000Z',
        expires_at: '2025-12-31T00:00:00.000Z',
      },
    ];

    const indexes = indexDefinitions(schema.web_browser_continuations);
    const indexed = claimWork(indexes, rows, 'production', nowIso);
    const unindexed = claimWork(new Map(), rows, 'production', nowIso);

    expect(indexed).toBe(2);
    expect(unindexed).toBe(rows.length + 2);
    expect(indexed).toBeLessThan(unindexed / 1000);
  });
});
