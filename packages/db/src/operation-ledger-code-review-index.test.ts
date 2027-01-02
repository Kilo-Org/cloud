/**
 * Guards the concurrent partial index on public.operation_ledgers that serves
 * code-review ledger settlement and stale-review reaping by operation key.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type IndexDefinition,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0524_operation_ledgers_code_review_operation_key_index';
const CODE_REVIEW_INDEX = 'IDX_operation_ledgers_code_review_operation_key';
const CODE_REVIEW_PREDICATE = `"operation_ledgers"."domain" = 'code_review'`;

type LedgerRow = {
  domain: string;
  operation_key: string;
};

function isCodeReviewRow(row: LedgerRow): boolean {
  return row.domain === 'code_review';
}

/**
 * Deterministic structural work model. Code-review settlement looks up rows by
 * operation_key without a kilo_user_id predicate. When the partial concurrent
 * index exists only code_review rows are candidates; without it every domain's
 * row is visited.
 */
function settlementWork(indexes: Map<string, IndexDefinition>, rows: LedgerRow[]): number {
  const index = indexes.get(CODE_REVIEW_INDEX);
  const hasCodeReviewIndex =
    index?.concurrently === true &&
    index.where?.sql === CODE_REVIEW_PREDICATE &&
    index.columns.length === 1 &&
    index.columns[0] === 'operation_key';
  return hasCodeReviewIndex ? rows.filter(isCodeReviewRow).length : rows.length;
}

describe('operation_ledgers code_review partial index', () => {
  it('declares the partial index as concurrent on operation_key', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get(CODE_REVIEW_INDEX)).toEqual({
      columns: ['operation_key'],
      unique: false,
      concurrently: true,
      where: { sql: CODE_REVIEW_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes and constraints unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toMatchObject({
      columns: ['kilo_user_id', 'domain', 'operation_key'],
      unique: true,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toMatchObject({
      columns: ['expires_at'],
      concurrently: true,
      where: { sql: `"operation_ledgers"."domain" = 'sandbox_v1'`, params: [] },
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toMatchObject({
      columns: ['intent', 'resource_key', 'status'],
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toMatchObject({
      columns: ['provider_ref'],
      where: { sql: `"operation_ledgers"."provider_ref" IS NOT NULL`, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(524);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot<{ id: string }>(previous.idx);
    const currentSnapshot = readSnapshot<{ where?: string; concurrently?: boolean }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const ledgerIndexes = currentSnapshot.tables['public.operation_ledgers']?.indexes ?? {};
    expect(Object.keys(ledgerIndexes)).toEqual(
      expect.arrayContaining([
        'UQ_operation_ledgers_kilo_user_id_domain_operation_key',
        CODE_REVIEW_INDEX,
      ])
    );
    expect(ledgerIndexes[CODE_REVIEW_INDEX]?.concurrently).toBe(true);
    expect(ledgerIndexes[CODE_REVIEW_INDEX]?.where).toBe(CODE_REVIEW_PREDICATE);
  });

  it('records the migration in the migration journal', () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
  });

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${CODE_REVIEW_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CODE_REVIEW_INDEX}" ON "operation_ledgers" USING btree ("operation_key") WHERE ${CODE_REVIEW_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS (?:"[^"]+"\.)?"[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('visits only code_review rows for operation-key settlement lookups', () => {
    const otherDomains: LedgerRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      domain: index % 2 === 0 ? 'sandbox_v1' : 'cloud_agent',
      operation_key: `other:${index}`,
    }));
    const rows: LedgerRow[] = [
      ...otherDomains,
      { domain: 'code_review', operation_key: 'review:1' },
      { domain: 'code_review', operation_key: 'review:2' },
    ];

    const indexes = indexDefinitions(schema.operation_ledgers);
    const indexed = settlementWork(indexes, rows);
    const unindexed = settlementWork(new Map(), rows);

    expect(indexed).toBe(2);
    expect(unindexed).toBe(rows.length);
    expect(indexed).toBeLessThan(unindexed / 1000);

    const otherOnly = settlementWork(indexes, otherDomains);
    expect(otherOnly).toBe(0);
  });
});
