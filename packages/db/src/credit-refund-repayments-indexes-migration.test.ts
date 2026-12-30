/**
 * Guards the sparse concurrent partial indexes for refund principal lookups:
 * `IDX_credit_transactions_user_refund_principal` and
 * `IDX_credit_transactions_org_refund_principal`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type WhereQuery,
} from './__tests__/migration-test-helpers';
import { outstandingRefundDebts } from './credit-refund-repayments';
import * as schema from './schema';

const MIGRATION_TAG = '0488_credit_transactions_refund_principal_indexes';

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  refund_principal_microdollars: number | null;
};

function matchesDeclaredPredicate(whereSql: string | null, row: SyntheticCreditTransaction) {
  if (!whereSql) return true;
  return whereSql.split(' AND ').every(clause => {
    const trimmed = clause.trim();
    if (trimmed === '"credit_transactions"."organization_id" IS NULL') {
      return row.organization_id === null;
    }
    if (trimmed === '"credit_transactions"."organization_id" IS NOT NULL') {
      return row.organization_id !== null;
    }
    if (trimmed === '"credit_transactions"."refund_principal_microdollars" IS NOT NULL') {
      return row.refund_principal_microdollars !== null;
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function indexWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  owner: { type: 'user'; id: string } | { type: 'organization'; id: string }
) {
  const indexedRows = rows
    .filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row))
    .filter(row =>
      owner.type === 'organization'
        ? row.organization_id === owner.id
        : row.kilo_user_id === owner.id && row.organization_id === null
    );
  const ownerColumn = owner.type === 'organization' ? 'organization_id' : 'kilo_user_id';
  const sorted = [...indexedRows].sort((left, right) => {
    const leftKey = index.columns.map(column =>
      String(left[column as keyof SyntheticCreditTransaction] ?? '')
    );
    const rightKey = index.columns.map(column =>
      String(right[column as keyof SyntheticCreditTransaction] ?? '')
    );
    for (let position = 0; position < leftKey.length; position++) {
      const comparison = (leftKey[position] ?? '').localeCompare(rightKey[position] ?? '');
      if (comparison !== 0) return comparison;
    }
    return 0;
  });
  expect(index.columns[0]).toBe(ownerColumn);
  return sorted.length;
}

describe('credit transactions refund principal indexes', () => {
  it('declares both sparse refund principal indexes as concurrent in the schema', () => {
    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_user_refund_principal')).toEqual({
      columns: ['kilo_user_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('IDX_credit_transactions_org_refund_principal')).toEqual({
      columns: ['organization_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL',
        params: [],
      },
    });
  });

  it('keeps every existing credit_transactions index unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    expect([...indexes.keys()]).toEqual([
      'IDX_credit_transactions_created_at',
      'IDX_credit_transactions_is_free',
      'IDX_credit_transactions_kilo_user_id',
      'IDX_credit_transactions_credit_category',
      'IDX_credit_transactions_stripe_payment_id',
      'IDX_credit_transactions_original_transaction_id',
      'IDX_credit_transactions_coinbase_credit_block_id',
      'IDX_credit_transactions_organization_id',
      'IDX_credit_transactions_org_visible_created_id',
      'IDX_credit_transactions_source_transaction_id',
      'IDX_credit_transactions_unique_category',
      'IDX_credit_transactions_user_refund_principal',
      'IDX_credit_transactions_org_refund_principal',
      'IDX_credit_transactions_user_kiloclaw_hosting_created',
      'IDX_credit_transactions_org_paid_positive',
      'IDX_credit_transactions_user_positive_expiry',
      'IDX_credit_transactions_org_positive_expiry',
      'IDX_credit_transactions_user_negative_created',
      'IDX_credit_transactions_org_negative_created',
      'IDX_credit_transactions_category_free_created',
      'IDX_credit_transactions_org_created_id_desc',
      'IDX_credit_transactions_user_paid_positive_summary',
      'IDX_credit_transactions_user_personal_created_id',
      'IDX_credit_transactions_user_category',
      'IDX_credit_transactions_user_paid_positive_created_id',
      'IDX_credit_transactions_category_stats_cover',
    ]);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_source_transaction_id')).toEqual({
      columns: ['source_transaction_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_unique_category')).toEqual({
      columns: ['kilo_user_id', 'credit_category'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: {
        sql: '"credit_transactions"."check_category_uniqueness" = TRUE',
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(488);
    expect(entry.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0487_active_partial_indexes');
    expect(entry.when).toBeGreaterThan(1797484000000);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = Object.keys(
      currentSnapshot.tables['public.credit_transactions']?.indexes ?? {}
    );
    expect(indexes).toContain('IDX_credit_transactions_user_refund_principal');
    expect(indexes).toContain('IDX_credit_transactions_org_refund_principal');
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_refund_principal";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_refund_principal" ON "credit_transactions" USING btree ("kilo_user_id","created_at","id") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_refund_principal";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_refund_principal" ON "credit_transactions" USING btree ("organization_id","created_at","id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns the index predicates and ordering with outstandingRefundDebts', async () => {
    type SelectCall = { where: unknown; orderBy: unknown[] };
    const fakeTransaction = () => {
      const calls: SelectCall[] = [];
      const tx = {
        select() {
          const call: SelectCall = { where: undefined, orderBy: [] };
          calls.push(call);
          const builder = {
            from() {
              return builder;
            },
            where(condition: unknown) {
              call.where = condition;
              return builder;
            },
            orderBy(...columns: unknown[]) {
              call.orderBy = columns;
              return builder;
            },
            then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
              return Promise.resolve([]).then(resolve, reject);
            },
          };
          return builder;
        },
      };
      return { tx: tx as never, calls };
    };
    const dialect = new PgDialect();
    const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();

    for (const owner of [
      { type: 'user' as const, id: 'user-1' },
      { type: 'organization' as const, id: 'org-1' },
    ]) {
      const fake = fakeTransaction();
      await outstandingRefundDebts(fake.tx, owner);
      expect(fake.calls).toHaveLength(1);
      const query = dialect.sqlToQuery(fake.calls[0]!.where as never);
      const sql = normalize(query.sql).toLowerCase();
      expect(sql).toContain('"credit_transactions"."refund_principal_microdollars" is not null');
      expect(sql).toContain('"credit_transactions"."refund_principal_microdollars" <= $');
      expect(sql).toContain('"credit_transactions"."amount_microdollars" <= $');
      if (owner.type === 'organization') {
        expect(sql).toContain('"credit_transactions"."organization_id" = $');
        expect(query.params).toEqual(['org-1', 0, 0]);
      } else {
        expect(sql).toContain('"credit_transactions"."kilo_user_id" = $');
        expect(sql).toContain('"credit_transactions"."organization_id" is null');
        expect(query.params).toEqual(['user-1', 0, 0]);
      }
      expect(
        fake.calls[0]!.orderBy.map(column =>
          normalize(dialect.sqlToQuery(column as never).sql).toLowerCase()
        )
      ).toEqual(['"credit_transactions"."created_at" asc', '"credit_transactions"."id" asc']);
    }
  });

  it('prunes non-refund owner history from both declared partial indexes', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `user-topup-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-01T00:00:${index.toString().padStart(5, '0')}Z`,
        refund_principal_microdollars: null,
      });
    }
    rows.push({
      id: 'user-refund-1',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-02T00:00:00000Z',
      refund_principal_microdollars: -100,
    });
    rows.push({
      id: 'user-refund-2',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-03T00:00:00000Z',
      refund_principal_microdollars: -200,
    });
    rows.push({
      id: 'org-refund-on-user',
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      created_at: '2026-01-04T00:00:00000Z',
      refund_principal_microdollars: -300,
    });
    for (let index = 0; index < 500; index++) {
      rows.push({
        id: `org-topup-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `org-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-02-01T00:00:${index.toString().padStart(5, '0')}Z`,
        refund_principal_microdollars: null,
      });
    }

    const indexes = declaredIndexDefinitions(schema.credit_transactions);
    const userIndex = indexes.get('IDX_credit_transactions_user_refund_principal');
    const orgIndex = indexes.get('IDX_credit_transactions_org_refund_principal');
    if (!userIndex || !orgIndex) throw new Error('missing refund principal index');

    const userWorkCount = indexWorkCount(userIndex, rows, { type: 'user', id: 'user-1' });
    const orgWorkCount = indexWorkCount(orgIndex, rows, {
      type: 'organization',
      id: 'org-1',
    });

    expect(rows).toHaveLength(1703);
    expect(userWorkCount).toBe(2);
    expect(orgWorkCount).toBe(1);
  });
});
