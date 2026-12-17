/**
 * Guards the concurrent partial index on operation_ledgers(operation_key) for
 * code_review rows. Like `migration-journal.test.ts` this reads the generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_operation_ledgers_code_review_operation_key_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_operation_ledgers_code_review_operation_key';
const INDEX_PREDICATE = `"operation_ledgers"."domain" = 'code_review'`;

type WhereQuery = { sql: string; params: unknown[] };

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of the code-review ledger settlement lookup: the partial
 * index on operation_ledgers(operation_key) visits only code_review rows,
 * while a scan must read every row across all operation_ledgers domains.
 */
function codeReviewLookupWork(
  indexed: boolean,
  totalRows: number,
  codeReviewRows: number
): number {
  if (indexed) return Math.ceil(Math.log2(Math.max(codeReviewRows, 2))) + 1;
  return totalRows;
}

describe('operation_ledgers code_review operation_key index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);

    const lookupIndex = indexes.get(INDEX_NAME);
    expect(lookupIndex).toEqual({
      columns: ['operation_key'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing operation_ledgers indexes unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);

    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toEqual({
      columns: ['kilo_user_id', 'domain', 'operation_key'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_status_expires_at')).toEqual({
      columns: ['status', 'expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      where: { sql: `"operation_ledgers"."domain" = 'sandbox_v1'`, params: [] },
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toEqual({
      columns: ['intent', 'resource_key', 'status'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toEqual({
      columns: ['provider_ref'],
      unique: false,
      concurrently: undefined,
      where: { sql: `"operation_ledgers"."provider_ref" IS NOT NULL`, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(494);
    expect(entry.when).toBeGreaterThan(previous.when);

    for (const earlier of journal.entries) {
      if (earlier.idx < entry.idx) expect(entry.when).toBeGreaterThan(earlier.when);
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
    const ledgerIndexes = Object.keys(
      currentSnapshot.tables['public.operation_ledgers']?.indexes ?? {}
    );
    expect(ledgerIndexes).toEqual(
      expect.arrayContaining([
        'UQ_operation_ledgers_kilo_user_id_domain_operation_key',
        'IDX_operation_ledgers_status_expires_at',
        'IDX_operation_ledgers_sandbox_v1_expires_at',
        'IDX_operation_ledgers_admin_renewal_batch',
        'IDX_operation_ledgers_provider_ref',
        INDEX_NAME,
      ])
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "operation_ledgers" USING btree ("operation_key") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the code-review ledger lookup predicate and bounds scan work', () => {
    const source = readRepoFile('apps/web/src/lib/code-reviews/code-review-ledger.ts');

    expect(source).toContain("eq(operation_ledgers.domain, 'code_review')");
    expect(source).toContain('eq(operation_ledgers.operation_key, `review:${params.reviewId}`)');

    const lookupIndex = indexDefinitions(schema.operation_ledgers).get(INDEX_NAME);
    const indexed =
      lookupIndex?.concurrently === true &&
      lookupIndex.unique === false &&
      lookupIndex.columns.length === 1 &&
      lookupIndex.columns[0] === 'operation_key' &&
      lookupIndex.where?.sql === INDEX_PREDICATE;

    const totalRows = 1_000_000;
    const codeReviewRows = 10_000;

    const unindexedWork = codeReviewLookupWork(false, totalRows, codeReviewRows);
    const indexedWork = codeReviewLookupWork(true, totalRows, codeReviewRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBeLessThan(unindexedWork / 10000);

    const actualWork = codeReviewLookupWork(indexed, totalRows, codeReviewRows);
    expect(actualWork).toBeLessThan(unindexedWork / 10000);
  });
});
