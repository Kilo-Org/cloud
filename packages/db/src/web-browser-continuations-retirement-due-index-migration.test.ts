/**
 * Guards the concurrent partial expression index that serves the UTS browser
 * session retirement reconciliation cron on `web_browser_continuations`.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0533_web_browser_continuations_retirement_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';
const RETIREMENT_PREFIX = 'uts-session-retirement:';
const RETIREMENT_PREDICATE = `starts_with("web_browser_continuations"."proof_hash", '${RETIREMENT_PREFIX}')`;

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type ContinuationRow = {
  proof_hash: string;
  environment: string;
  retry_at: string;
  expires_at: string;
};

/**
 * Deterministic structural work model for the reconciliation cron query.
 * Only the retirement partial expression index lets the planner visit just the
 * matching retirement receipts in retryAt order; without it every row is read.
 */
function reconciliationWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ContinuationRow[],
  environment: string,
  nowIso: string
): { rowsVisited: number; rowsSorted: number } {
  const index = indexes.get(INDEX_NAME);
  const hasIndex =
    index?.concurrently === true &&
    index.where === RETIREMENT_PREDICATE &&
    index.columns.length === 3 &&
    index.columns[0] === `("facts"->>'environment')` &&
    index.columns[1] === `("facts"->>'retryAt')` &&
    index.columns[2] === 'expires_at';

  const matching = rows.filter(
    row =>
      row.proof_hash.startsWith(RETIREMENT_PREFIX) &&
      row.expires_at > nowIso &&
      row.environment === environment &&
      row.retry_at <= nowIso
  );
  return hasIndex
    ? { rowsVisited: matching.length, rowsSorted: 0 }
    : { rowsVisited: rows.length, rowsSorted: matching.length };
}

describe('web_browser_continuations retirement due index', () => {
  it('declares the concurrent partial expression index', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [`("facts"->>'environment')`, `("facts"->>'retryAt')`, 'expires_at'],
      unique: false,
      concurrently: true,
      where: RETIREMENT_PREDICATE,
    });
  });

  it('keeps existing indexes and constraints unchanged', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect([...indexes.keys()]).toEqual([
      'idx_web_browser_continuations_binding',
      'idx_web_browser_continuations_expires_at',
      'idx_web_browser_continuations_user_id',
      'idx_web_browser_continuations_captcha_guid',
      INDEX_NAME,
    ]);
    for (const existing of [
      'idx_web_browser_continuations_binding',
      'idx_web_browser_continuations_expires_at',
      'idx_web_browser_continuations_user_id',
      'idx_web_browser_continuations_captcha_guid',
    ]) {
      expect(indexes.get(existing)).toMatchObject({
        unique: false,
        concurrently: undefined,
        where: null,
      });
    }

    const config = getTableConfig(schema.web_browser_continuations);
    expect(config.columns.find(column => column.primary)?.name).toBe('proof_hash');
    expect(config.columns.map(column => column.name)).toEqual([
      'proof_hash',
      'binding_hash',
      'generation',
      'kind',
      'user_id',
      'captcha_guid',
      'facts',
      'expires_at',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(533);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0532_auto_routing_usage_hourly_hour_btree_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0533_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.web_browser_continuations']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [
          { expression: `("facts"->>'environment')`, isExpression: true, asc: true, nulls: 'last' },
          { expression: `("facts"->>'retryAt')`, isExpression: true, asc: true, nulls: 'last' },
          { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        ],
        isUnique: false,
        where: RETIREMENT_PREDICATE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_browser_continuations" USING btree (("facts"->>'environment'), ("facts"->>'retryAt'), "expires_at") WHERE ${RETIREMENT_PREDICATE};`,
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

  it('visits and orders only due retirement receipts through the partial expression index', () => {
    const nowIso = '2026-12-19T12:00:00.000Z';
    const rows: ContinuationRow[] = [];
    for (let index = 0; index < 40; index++) {
      rows.push({
        proof_hash: `uts-session-retirement:due-${index}`,
        environment: index % 2 === 0 ? 'production' : 'development',
        retry_at: '2026-12-19T11:00:00.000Z',
        expires_at: '2027-01-18T00:00:00.000Z',
      });
      rows.push({
        proof_hash: `uts-session-retirement:fresh-${index}`,
        environment: 'production',
        retry_at: '2026-12-19T13:00:00.000Z',
        expires_at: '2027-01-18T00:00:00.000Z',
      });
      rows.push({
        proof_hash: `regular-continuation-${index}`,
        environment: 'production',
        retry_at: '2026-12-19T11:00:00.000Z',
        expires_at: '2027-01-18T00:00:00.000Z',
      });
    }

    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect(reconciliationWork(indexes, rows, 'production', nowIso)).toEqual({
      rowsVisited: 20,
      rowsSorted: 0,
    });

    const withoutIndex = new Map(indexes);
    withoutIndex.delete(INDEX_NAME);
    expect(reconciliationWork(withoutIndex, rows, 'production', nowIso)).toEqual({
      rowsVisited: 120,
      rowsSorted: 20,
    });
  });
});
