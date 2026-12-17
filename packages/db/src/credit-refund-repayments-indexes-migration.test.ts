/**
 * Guards the concurrent sparse partial indexes added to `credit_transactions`
 * for `outstandingRefundDebts` lookups. Like `migration-journal.test.ts` this
 * reads the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0485_credit_transactions_refund_principal_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX = 'IDX_credit_transactions_user_refund_principal';
const ORG_INDEX = 'IDX_credit_transactions_org_refund_principal';
const USER_WHERE =
  '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL';
const ORG_WHERE =
  '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."refund_principal_microdollars" IS NOT NULL';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.credit_transactions);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(
            column => (column as { name?: string }).name ?? dialect.sqlToQuery(column as SQL).sql
          ),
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

function readRefundSource(): string {
  return fs.readFileSync(path.join(__dirname, 'credit-refund-repayments.ts'), 'utf-8');
}

describe('credit_transactions refund principal index migration', () => {
  it('declares both sparse partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const user = indexes.get(USER_INDEX);
    expect(user?.columns).toEqual(['kilo_user_id', 'created_at', 'id']);
    expect(user?.unique).toBe(false);
    expect(user?.concurrently).toBe(true);
    expect(user?.where?.params).toEqual([]);
    expect(user?.where?.sql).toBe(USER_WHERE);

    const org = indexes.get(ORG_INDEX);
    expect(org?.columns).toEqual(['organization_id', 'created_at', 'id']);
    expect(org?.unique).toBe(false);
    expect(org?.concurrently).toBe(true);
    expect(org?.where?.params).toEqual([]);
    expect(org?.where?.sql).toBe(ORG_WHERE);
  });

  it('keeps the existing credit_transactions indexes unchanged', () => {
    const indexes = indexDefinitions();
    expect(indexes.get('IDX_credit_transactions_created_at')?.columns).toEqual(['created_at']);
    expect(indexes.get('IDX_credit_transactions_is_free')?.columns).toEqual(['is_free']);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')?.columns).toEqual(['kilo_user_id']);
    expect(indexes.get('IDX_credit_transactions_credit_category')?.columns).toEqual([
      'credit_category',
    ]);
    expect(indexes.get('IDX_credit_transactions_stripe_payment_id')?.unique).toBe(true);
    expect(indexes.get('IDX_credit_transactions_original_transaction_id')?.unique).toBe(true);
    expect(indexes.get('IDX_credit_transactions_coinbase_credit_block_id')?.unique).toBe(true);
    expect(indexes.get('IDX_credit_transactions_organization_id')?.columns).toEqual([
      'organization_id',
    ]);
    expect(indexes.get('IDX_credit_transactions_source_transaction_id')?.concurrently).toBe(true);
    expect(indexes.get('IDX_credit_transactions_unique_category')?.columns).toEqual([
      'kilo_user_id',
      'credit_category',
    ]);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);
    for (const entry of journal.entries.slice(0, -1)) {
      expect(latest.when).toBeGreaterThan(entry.when);
    }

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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "credit_transactions" USING btree ("kilo_user_id","created_at","id") WHERE ${USER_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "credit_transactions" USING btree ("organization_id","created_at","id") WHERE ${ORG_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY "[^"]+"[^;]+IF NOT EXISTS/);
  });

  it('matches the partial index predicates to the production query predicates', () => {
    const source = readRefundSource();
    expect(source).toContain('eq(credit_transactions.kilo_user_id, owner.id)');
    expect(source).toContain('isNull(credit_transactions.organization_id)');
    expect(source).toContain('eq(credit_transactions.organization_id, owner.id)');
    expect(source).toContain('isNotNull(credit_transactions.refund_principal_microdollars)');
    expect(source).toContain(
      'orderBy(asc(credit_transactions.created_at), asc(credit_transactions.id))'
    );
  });

  it('uses the sparse partial indexes without sorting and bounds scanned rows', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE credit_transactions (
        id TEXT PRIMARY KEY,
        kilo_user_id TEXT NOT NULL,
        organization_id TEXT,
        refund_principal_microdollars INTEGER,
        amount_microdollars INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        check_category_uniqueness INTEGER NOT NULL DEFAULT 0
      );
    `);

    const dialect = new PgDialect();
    for (const index of getTableConfig(schema.credit_transactions).indexes) {
      if (index.config.columns.some(column => 'isExpression' in column && column.isExpression)) {
        continue;
      }
      const columns = index.config.columns
        .map(column => `"${(column as { name: string }).name}"`)
        .join(',');
      const where = index.config.where
        ? ` WHERE ${dialect.sqlToQuery(index.config.where).sql}`
        : '';
      const unique = index.config.unique ? 'UNIQUE ' : '';
      try {
        db.exec(
          `CREATE ${unique}INDEX "${index.config.name}" ON "credit_transactions" (${columns})${where}`
        );
      } catch {
        // Indexes over columns not modeled in this minimal SQLite table are irrelevant here.
      }
    }

    const insert = db.prepare(
      `INSERT INTO credit_transactions
        (id, kilo_user_id, organization_id, refund_principal_microdollars, amount_microdollars, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const ownerRows = 2000;
    for (let i = 0; i < ownerRows; i++) {
      const id = `row-${i.toString().padStart(5, '0')}`;
      const isRefund = i === 1500 || i === 1900;
      // Organization rows also share kilo_user_id to mirror real account history.
      insert.run(
        id,
        'user-1',
        i % 3 === 0 && !isRefund ? 'org-shared' : null,
        isRefund ? -10 : null,
        isRefund ? -10 : 100,
        `2026-01-01T00:${Math.floor(i / 60)
          .toString()
          .padStart(2, '0')}:${(i % 60).toString().padStart(2, '0')}.000Z`
      );
      insert.run(
        `org-${i.toString().padStart(5, '0')}`,
        'org-member',
        'org-1',
        i === 100 ? -5 : null,
        i === 100 ? -5 : 100,
        `2026-01-02T00:00:${(i % 60).toString().padStart(2, '0')}.000Z`
      );
    }

    let scanned = 0;
    db.function('bump', { deterministic: false }, value => {
      if (value !== null) scanned += 1;
      return 0;
    });

    const queryFor = (predicate: string, orderBy: string) =>
      `SELECT id FROM credit_transactions WHERE ${predicate} AND bump(id) = 0 ORDER BY ${orderBy}`;

    const userQuery = queryFor(
      'kilo_user_id = ? AND organization_id IS NULL AND refund_principal_microdollars IS NOT NULL AND refund_principal_microdollars <= 0 AND amount_microdollars <= 0',
      'created_at ASC, id ASC'
    );
    const orgQuery = queryFor(
      'organization_id = ? AND refund_principal_microdollars IS NOT NULL AND refund_principal_microdollars <= 0 AND amount_microdollars <= 0',
      'created_at ASC, id ASC'
    );

    const planFor = (query: string, param: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(param) as { detail: string }[])
        .map(row => row.detail)
        .join('\n');

    const userPlan = planFor(userQuery, 'user-1');
    expect(userPlan).toContain(`USING INDEX ${USER_INDEX}`);
    expect(userPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    expect(userPlan).not.toMatch(new RegExp(`SCAN ${ORG_INDEX}`));

    const orgPlan = planFor(orgQuery, 'org-1');
    expect(orgPlan).toContain(`USING INDEX ${ORG_INDEX}`);
    expect(orgPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

    const lookups = 10;
    let userRows = 0;
    let orgRows = 0;
    for (let i = 0; i < lookups; i++) {
      userRows = (db.prepare(userQuery).all('user-1') as { id: string }[]).length;
      orgRows = (db.prepare(orgQuery).all('org-1') as { id: string }[]).length;
    }
    expect(userRows).toBe(2);
    expect(orgRows).toBe(1);
    // Each lookup visits only the sparse refund rows in the owner's partial index,
    // never the full owner history (2000 rows per owner).
    expect(scanned).toBe(lookups * (userRows + orgRows));
    expect(scanned).toBeLessThan(lookups * ownerRows);
    db.close();
  });
});
