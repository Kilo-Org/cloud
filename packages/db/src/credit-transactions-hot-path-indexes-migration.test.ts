/**
 * Guards the sparse concurrent partial indexes for the KiloPass state hosting
 * lookup and organization balance paid-credit probe:
 * `IDX_credit_transactions_user_kiloclaw_hosting_created` and
 * `IDX_credit_transactions_org_paid_positive`. Like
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

const MIGRATION_TAG = '0502_credit_transactions_kilo_pass_org_balance_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  amount_microdollars: number;
  credit_category: string | null;
  is_free: boolean;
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
    if (trimmed === '"credit_transactions"."amount_microdollars" < 0') {
      return row.amount_microdollars < 0;
    }
    if (trimmed === '"credit_transactions"."amount_microdollars" > 0') {
      return row.amount_microdollars > 0;
    }
    if (trimmed === '"credit_transactions"."is_free" = false') {
      return row.is_free === false;
    }
    if (trimmed === '"credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\'') {
      return (row.credit_category ?? '').startsWith('kiloclaw-subscription');
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function indexWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  owner: { type: 'user'; id: string } | { type: 'organization'; id: string }
) {
  expect(index.columns[0]).toBe(owner.type === 'organization' ? 'organization_id' : 'kilo_user_id');
  const owned = rows.filter(row =>
    owner.type === 'organization'
      ? row.organization_id === owner.id
      : row.kilo_user_id === owner.id && row.organization_id === null
  );
  return owned.filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row)).length;
}

describe('credit transactions hot path indexes', () => {
  it('declares both hot path indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_user_kiloclaw_hosting_created')).toEqual({
      columns: ['kilo_user_id', 'created_at', 'amount_microdollars'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\'',
        params: [],
      },
    });
    expect(indexes.get('IDX_credit_transactions_org_paid_positive')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0',
        params: [],
      },
    });
  });

  it('keeps every pre-existing credit_transactions index intact', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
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
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(502);
    expect(entry.when).toBeGreaterThan(1797520000000);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0501_snapshot.json'), 'utf-8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0502_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = Object.keys(
      currentSnapshot.tables['public.credit_transactions']?.indexes ?? {}
    );
    expect(indexes).toContain('IDX_credit_transactions_user_kiloclaw_hosting_created');
    expect(indexes).toContain('IDX_credit_transactions_org_paid_positive');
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_kiloclaw_hosting_created";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_kiloclaw_hosting_created" ON "credit_transactions" USING btree ("kilo_user_id","created_at","amount_microdollars") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE 'kiloclaw-subscription%';`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_paid_positive";',
      `CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_paid_positive" ON "credit_transactions" USING btree ("organization_id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0;`,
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

  it('aligns the partial predicates with the hot path queries', () => {
    const kiloPassSource = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'routers',
        'kilo-pass-router.ts'
      ),
      'utf-8'
    );
    expect(kiloPassSource).toContain('eq(credit_transactions.kilo_user_id, params.kiloUserId)');
    expect(kiloPassSource).toContain('isNull(credit_transactions.organization_id)');
    expect(kiloPassSource).toContain('sql`${credit_transactions.amount_microdollars} < 0`');
    expect(kiloPassSource).toContain(
      "sql`${credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'`"
    );

    const accountAccessSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'worker-utils', 'src', 'account-access.ts'),
      'utf-8'
    );
    expect(accountAccessSource).toContain(
      'where paid.organization_id in ${organizationFamilyMemberIds}'
    );
    expect(accountAccessSource).toContain('and paid.organization_id is not null');
    expect(accountAccessSource).toContain('and paid.is_free = false');
    expect(accountAccessSource).toContain('and paid.amount_microdollars > 0');
  });

  it('prunes unrelated owner history from both declared partial indexes', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `user-topup-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-01T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: 1_000,
        credit_category: 'stripe-topup',
        is_free: false,
      });
    }
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `user-consumption-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-02T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: -50,
        credit_category: 'kpo:consumption:request',
        is_free: false,
      });
    }
    for (let index = 0; index < 3; index++) {
      rows.push({
        id: `user-hosting-${index}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-03T00:00:0000${index}Z`,
        amount_microdollars: -250,
        credit_category: 'kiloclaw-subscription:monthly',
        is_free: false,
      });
    }
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `org-debit-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `org-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-02-01T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: -100,
        credit_category: index % 2 === 0 ? 'kpo:consumption:request' : 'credit-expiration',
        is_free: false,
      });
    }
    for (let index = 0; index < 100; index++) {
      rows.push({
        id: `org-free-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `org-free-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-03-01T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: 500,
        credit_category: 'free-grant',
        is_free: true,
      });
    }
    for (let index = 0; index < 2; index++) {
      rows.push({
        id: `org-paid-${index}`,
        kilo_user_id: `org-paid-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-04-01T00:00:0000${index}Z`,
        amount_microdollars: 10_000,
        credit_category: 'stripe-topup',
        is_free: false,
      });
    }

    const indexes = indexDefinitions(schema.credit_transactions);
    const userIndex = indexes.get('IDX_credit_transactions_user_kiloclaw_hosting_created');
    const orgIndex = indexes.get('IDX_credit_transactions_org_paid_positive');
    if (!userIndex || !orgIndex) throw new Error('missing hot path index');

    const userWorkCount = indexWorkCount(userIndex, rows, { type: 'user', id: 'user-1' });
    const orgWorkCount = indexWorkCount(orgIndex, rows, { type: 'organization', id: 'org-1' });

    expect(rows).toHaveLength(2505);
    expect(userWorkCount).toBe(3);
    expect(orgWorkCount).toBe(2);
  });
});
