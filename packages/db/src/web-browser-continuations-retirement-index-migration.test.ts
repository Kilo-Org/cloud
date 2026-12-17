/**
 * Guards the concurrent partial expression index that serves the recurring UTS
 * browser session retirement reconciliation query on `web_browser_continuations`.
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

const MIGRATION_TAG = '0497_web_browser_continuations_retirement_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';
const RETIREMENT_PREFIX = 'uts-session-retirement:';

type IndexColumn = { name?: unknown; expression: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return {
              name,
              expression: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
            };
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
  proofHash: string;
  environment: string;
  retryAt: string;
  expiresAt: string;
};

type RetirementIndex = { columns: IndexColumn[]; where: string | null } | undefined;

/**
 * Models the reconciliation query: due retirement receipts for one environment,
 * ordered by retry time. Without a matching partial expression index the planner
 * scans every continuation row and sorts the matching set; with it, the scan is
 * restricted to the partial index and already ordered, so no sort is needed.
 */
function planRetirementQuery(
  index: RetirementIndex,
  rows: ContinuationRow[],
  environment: string,
  nowIso: string
) {
  const expressions = index ? index.columns.map(column => column.expression) : [];
  const hasEnvironment = expressions.some(expression => expression.includes("->> 'environment'"));
  const hasRetryAt = expressions.some(expression => expression.includes("->> 'retryAt'"));
  const hasPartialPredicate = index?.where?.includes(RETIREMENT_PREFIX) ?? false;
  const usable = hasEnvironment && hasRetryAt && hasPartialPredicate;

  const scanned = usable ? rows.filter(row => row.proofHash.startsWith(RETIREMENT_PREFIX)) : rows;
  const matching = scanned.filter(
    row =>
      row.proofHash.startsWith(RETIREMENT_PREFIX) &&
      row.expiresAt > nowIso &&
      row.environment === environment &&
      row.retryAt <= nowIso
  );
  const ordered = usable
    ? matching
    : [...matching].sort((left, right) => left.retryAt.localeCompare(right.retryAt));
  const matched = ordered.slice(0, 12);

  return {
    scanned: scanned.length,
    sorts: usable ? 0 : matched.length,
    returned: matched.length,
  };
}

describe('web_browser_continuations retirement partial expression index', () => {
  it('declares the concurrent partial expression index on environment, retryAt, and expires_at', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    const retirement = indexes.get(INDEX_NAME);
    expect(retirement).toBeDefined();
    if (!retirement) throw new Error(`missing ${INDEX_NAME}`);

    const normalized = retirement.columns.map(column => ({
      expression: column.expression.replaceAll('"web_browser_continuations".', ''),
      name: column.name,
    }));
    expect(normalized).toEqual([
      { expression: '("facts" ->> \'environment\')', name: undefined },
      { expression: '("facts" ->> \'retryAt\')', name: undefined },
      { expression: 'expires_at', name: 'expires_at' },
    ]);
    expect(retirement.unique).toBe(false);
    expect(retirement.concurrently).toBe(true);
    expect(retirement.where).toBe(
      `starts_with("web_browser_continuations"."proof_hash", '${RETIREMENT_PREFIX}')`
    );
  });

  it('keeps the existing columns and indexes unchanged', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);
    expect([...indexes.keys()]).toEqual([
      'idx_web_browser_continuations_binding',
      'idx_web_browser_continuations_expires_at',
      'idx_web_browser_continuations_user_id',
      'idx_web_browser_continuations_captcha_guid',
      INDEX_NAME,
    ]);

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
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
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
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.web_browser_continuations']?.indexes[INDEX_NAME]).toEqual(
      {
        name: INDEX_NAME,
        columns: [
          {
            expression: '("facts" ->> \'environment\')',
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          {
            expression: '("facts" ->> \'retryAt\')',
            isExpression: true,
            asc: true,
            nulls: 'last',
          },
          {
            expression: 'expires_at',
            isExpression: false,
            asc: true,
            nulls: 'last',
          },
        ],
        isUnique: false,
        where: `starts_with("web_browser_continuations"."proof_hash", '${RETIREMENT_PREFIX}')`,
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
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);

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

  it('breaks out retry-safe concurrent index builds with no other DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_browser_continuations" USING btree (("facts" ->> 'environment'),("facts" ->> 'retryAt'),"expires_at") WHERE starts_with("web_browser_continuations"."proof_hash", '${RETIREMENT_PREFIX}');`,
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

  it('reduces retirement reconciliation scan and sort work to matching retirement rows', () => {
    const rows: ContinuationRow[] = [];
    for (let index = 0; index < 40; index++) {
      rows.push({
        proofHash: `uts-session-retirement:${index}`,
        environment: index % 2 === 0 ? 'production' : 'staging',
        retryAt: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        expiresAt: index < 30 ? '2026-01-02T00:00:00.000Z' : '2025-12-31T00:00:00.000Z',
      });
    }
    for (let index = 0; index < 200; index++) {
      rows.push({
        proofHash: `oauth-start:${index}`,
        environment: 'production',
        retryAt: '2025-01-01T00:00:00.000Z',
        expiresAt: '2026-01-02T00:00:00.000Z',
      });
    }

    const nowIso = '2026-01-01T00:01:00.000Z';
    const indexes = indexDefinitions(schema.web_browser_continuations);
    const retirement = indexes.get(INDEX_NAME);
    const fullScan = planRetirementQuery(undefined, rows, 'production', nowIso);
    const indexedScan = planRetirementQuery(retirement, rows, 'production', nowIso);

    expect(indexedScan.returned).toBe(fullScan.returned);
    expect(indexedScan.scanned).toBe(40);
    expect(indexedScan.scanned).toBeLessThan(fullScan.scanned);
    expect(indexedScan.sorts).toBe(0);
    expect(indexedScan.sorts).toBeLessThan(fullScan.sorts);
  });
});
