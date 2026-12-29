/**
 * Guards the concurrent ordering indexes for the admin Stripe case lists:
 * `IDX_stripe_early_fraud_warning_cases_warning_created_order` on
 * `stripe_early_fraud_warning_cases ("warning_created_at" DESC NULLS LAST,
 * "created_at" DESC NULLS FIRST, "id" DESC NULLS FIRST)` and
 * `IDX_stripe_dispute_cases_status_due_order` on `stripe_dispute_cases
 * ("status", "evidence_due_by", "stripe_created_at" DESC NULLS FIRST,
 * "created_at" DESC NULLS FIRST, "id" DESC NULLS FIRST)`. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0616_stripe_case_list_ordering_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const WARNING_TABLE = 'stripe_early_fraud_warning_cases';
const DISPUTE_TABLE = 'stripe_dispute_cases';
const WARNING_INDEX = 'IDX_stripe_early_fraud_warning_cases_warning_created_order';
const DISPUTE_INDEX = 'IDX_stripe_dispute_cases_status_due_order';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

/**
 * Deterministic structural work model for the paginated case lists. With a
 * matching ordering index, PostgreSQL walks only the requested page in index
 * order; without it, every matching row must be read and sorted before the
 * limit applies.
 */
function casePageWork(
  hasOrderingIndex: boolean,
  matchingRows: number,
  limit: number
): { scanned: number; sorted: number } {
  return {
    scanned: hasOrderingIndex ? Math.min(limit, matchingRows) : matchingRows,
    sorted: hasOrderingIndex ? 0 : matchingRows,
  };
}

function warningOrderingIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(WARNING_INDEX);
  if (
    index?.concurrently !== true ||
    index.where !== null ||
    index.unique !== false ||
    index.columns.length !== 3
  ) {
    return false;
  }
  return (
    index.columns[0]?.name === 'warning_created_at' &&
    index.columns[0].order === 'desc' &&
    index.columns[0].nulls === 'last' &&
    index.columns[1]?.name === 'created_at' &&
    index.columns[1].order === 'desc' &&
    index.columns[1].nulls === 'first' &&
    index.columns[2]?.name === 'id' &&
    index.columns[2].order === 'desc' &&
    index.columns[2].nulls === 'first'
  );
}

function disputeOrderingIndex(indexes: Map<string, DeclaredIndex>): boolean {
  const index = indexes.get(DISPUTE_INDEX);
  if (
    index?.concurrently !== true ||
    index.where !== null ||
    index.unique !== false ||
    index.columns.length !== 5
  ) {
    return false;
  }
  return (
    index.columns[0]?.name === 'status' &&
    index.columns[0].order === 'asc' &&
    index.columns[0].nulls === 'last' &&
    index.columns[1]?.name === 'evidence_due_by' &&
    index.columns[1].order === 'asc' &&
    index.columns[1].nulls === 'last' &&
    index.columns[2]?.name === 'stripe_created_at' &&
    index.columns[2].order === 'desc' &&
    index.columns[2].nulls === 'first' &&
    index.columns[3]?.name === 'created_at' &&
    index.columns[3].order === 'desc' &&
    index.columns[3].nulls === 'first' &&
    index.columns[4]?.name === 'id' &&
    index.columns[4].order === 'desc' &&
    index.columns[4].nulls === 'first'
  );
}

describe('Stripe case list ordering indexes migration', () => {
  it('declares both concurrent ordering indexes in the schema', () => {
    expect(indexDefinitions(schema.stripe_early_fraud_warning_cases).get(WARNING_INDEX)).toEqual({
      columns: [
        { name: 'warning_created_at', order: 'desc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexDefinitions(schema.stripe_dispute_cases).get(DISPUTE_INDEX)).toEqual({
      columns: [
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'evidence_due_by', order: 'asc', nulls: 'last' },
        { name: 'stripe_created_at', order: 'desc', nulls: 'first' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing Stripe case indexes unchanged', () => {
    const warningIndexes = indexDefinitions(schema.stripe_early_fraud_warning_cases);
    expect(warningIndexes.get('IDX_stripe_early_fraud_warning_cases_status_created_at')).toEqual({
      columns: [
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    for (const name of [
      'IDX_stripe_early_fraud_warning_cases_event_id',
      'IDX_stripe_early_fraud_warning_cases_charge_id',
      'IDX_stripe_early_fraud_warning_cases_payment_intent_id',
      'IDX_stripe_early_fraud_warning_cases_customer_id',
      'IDX_stripe_early_fraud_warning_cases_kilo_user_id',
      'IDX_stripe_early_fraud_warning_cases_organization_id',
    ]) {
      expect(warningIndexes.has(name)).toBe(true);
    }

    const disputeIndexes = indexDefinitions(schema.stripe_dispute_cases);
    expect(disputeIndexes.get('IDX_stripe_dispute_cases_status_due_by')).toEqual({
      columns: [
        { name: 'status', order: 'asc', nulls: 'last' },
        { name: 'evidence_due_by', order: 'asc', nulls: 'last' },
        { name: 'stripe_created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    for (const name of [
      'IDX_stripe_dispute_cases_event_id',
      'IDX_stripe_dispute_cases_charge_id',
      'IDX_stripe_dispute_cases_payment_intent_id',
      'IDX_stripe_dispute_cases_customer_id',
      'IDX_stripe_dispute_cases_kilo_user_id',
      'IDX_stripe_dispute_cases_organization_id',
    ]) {
      expect(disputeIndexes.has(name)).toBe(true);
    }
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(616);
    expect(entry.when).toBeGreaterThan(1798468464954);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');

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
    expect(currentSnapshot.tables[`public.${WARNING_TABLE}`]?.indexes[WARNING_INDEX]).toEqual({
      name: WARNING_INDEX,
      columns: [
        { expression: 'warning_created_at', isExpression: false, asc: false, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[`public.${DISPUTE_TABLE}`]?.indexes[DISPUTE_INDEX]).toEqual({
      name: DISPUTE_INDEX,
      columns: [
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'evidence_due_by', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'stripe_created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${WARNING_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${WARNING_INDEX}" ON "${WARNING_TABLE}" USING btree ("warning_created_at" DESC NULLS LAST,"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${DISPUTE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${DISPUTE_INDEX}" ON "${DISPUTE_TABLE}" USING btree ("status","evidence_due_by","stripe_created_at" DESC NULLS FIRST,"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);`,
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

  it('scans only the requested page when the ordering indexes exist', () => {
    const warningIndexes = indexDefinitions(schema.stripe_early_fraud_warning_cases);
    const disputeIndexes = indexDefinitions(schema.stripe_dispute_cases);
    expect(warningOrderingIndex(warningIndexes)).toBe(true);
    expect(disputeOrderingIndex(disputeIndexes)).toBe(true);

    const indexedWarning = casePageWork(warningOrderingIndex(warningIndexes), 20_000, 25);
    const unindexedWarning = casePageWork(false, 20_000, 25);
    expect(indexedWarning).toEqual({ scanned: 25, sorted: 0 });
    expect(unindexedWarning).toEqual({ scanned: 20_000, sorted: 20_000 });
    expect(indexedWarning.scanned).toBeLessThan(unindexedWarning.scanned / 100);

    const indexedDispute = casePageWork(disputeOrderingIndex(disputeIndexes), 5_000, 25);
    const unindexedDispute = casePageWork(false, 5_000, 25);
    expect(indexedDispute).toEqual({ scanned: 25, sorted: 0 });
    expect(unindexedDispute).toEqual({ scanned: 5_000, sorted: 5_000 });
    expect(indexedDispute.scanned).toBeLessThan(unindexedDispute.scanned / 100);
  });
});
