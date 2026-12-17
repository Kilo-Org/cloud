/**
 * Guards the partial composite indexes that accelerate open positive credit-lot
 * lookups for expiration reconciliation:
 * `IDX_credit_transactions_user_positive_expiry` and
 * `IDX_credit_transactions_org_positive_expiry`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_credit_transactions_positive_expiry_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  expiry_date: string | null;
  amount_microdollars: number;
};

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
    if (trimmed === '"credit_transactions"."amount_microdollars" > 0') {
      return row.amount_microdollars > 0;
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

describe('credit transactions positive expiry indexes', () => {
  it('declares both sparse positive expiry indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_user_positive_expiry')).toEqual({
      columns: ['kilo_user_id', 'expiry_date', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" > 0',
        params: [],
      },
    });
    expect(indexes.get('IDX_credit_transactions_org_positive_expiry')).toEqual({
      columns: ['organization_id', 'expiry_date', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0',
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(493);
    expect(entry.tag).toBe('0493_credit_transactions_positive_expiry_indexes');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0492_organizations_active_oss_sponsorship_name_index');
    expect(entry.when).toBeGreaterThan(1797492020000);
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
    const indexes = Object.keys(
      currentSnapshot.tables['public.credit_transactions']?.indexes ?? {}
    );
    expect(indexes).toContain('IDX_credit_transactions_user_positive_expiry');
    expect(indexes).toContain('IDX_credit_transactions_org_positive_expiry');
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_positive_expiry";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_positive_expiry" ON "credit_transactions" USING btree ("kilo_user_id","expiry_date","id") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" > 0;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_positive_expiry";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_positive_expiry" ON "credit_transactions" USING btree ("organization_id","expiry_date","id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."amount_microdollars" > 0;`,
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

  it('aligns the open-lot query literal predicate with the declared indexes', () => {
    const source = fs.readFileSync(path.join(__dirname, 'credit-expiration.ts'), 'utf-8');
    expect(source).toContain('sql`${creditTransactionsTable.amount_microdollars} > 0`');
    expect(source).not.toContain('gt(creditTransactionsTable.amount_microdollars, 0)');
  });

  it('prunes non-positive and cross-scope owner history from both declared partial indexes', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `user-debit-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        expiry_date: index % 2 === 0 ? '2026-01-01T00:00:00.000Z' : null,
        amount_microdollars: -100,
      });
    }
    rows.push({
      id: 'user-lot-expiring',
      kilo_user_id: 'user-1',
      organization_id: null,
      expiry_date: '2026-02-01T00:00:00.000Z',
      amount_microdollars: 100,
    });
    rows.push({
      id: 'user-lot-never',
      kilo_user_id: 'user-1',
      organization_id: null,
      expiry_date: null,
      amount_microdollars: 200,
    });
    rows.push({
      id: 'org-row-on-user',
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      expiry_date: '2026-02-01T00:00:00.000Z',
      amount_microdollars: 300,
    });
    for (let index = 0; index < 500; index++) {
      rows.push({
        id: `org-debit-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `org-user-${index}`,
        organization_id: 'org-1',
        expiry_date: '2026-01-01T00:00:00.000Z',
        amount_microdollars: -50,
      });
    }
    rows.push({
      id: 'org-lot-expiring',
      kilo_user_id: 'org-user-0',
      organization_id: 'org-1',
      expiry_date: null,
      amount_microdollars: 400,
    });

    const indexes = indexDefinitions(schema.credit_transactions);
    const userIndex = indexes.get('IDX_credit_transactions_user_positive_expiry');
    const orgIndex = indexes.get('IDX_credit_transactions_org_positive_expiry');
    if (!userIndex || !orgIndex) throw new Error('missing positive expiry index');

    const userWorkCount = indexWorkCount(userIndex, rows, { type: 'user', id: 'user-1' });
    const orgWorkCount = indexWorkCount(orgIndex, rows, {
      type: 'organization',
      id: 'org-1',
    });

    expect(rows).toHaveLength(1704);
    expect(userWorkCount).toBe(2);
    expect(orgWorkCount).toBe(2);
  });
});
