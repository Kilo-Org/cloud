/**
 * Guards the concurrent partial indexes for KiloPass hosting deductions and
 * organization paid-credit checks:
 * `IDX_credit_transactions_user_kiloclaw_deductions_created` and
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

const MIGRATION_TAG = '0500_credit_transactions_kilopass_and_org_balance_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  credit_category: string | null;
  amount_microdollars: number;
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
    if (trimmed === '"credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\'') {
      return row.credit_category?.startsWith('kiloclaw-subscription') ?? false;
    }
    if (trimmed === '"credit_transactions"."is_free" = FALSE') {
      return row.is_free === false;
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function kiloclawHostingWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  owner: string,
  startInclusiveIso: string,
  endExclusiveIso: string
) {
  expect(index.columns).toEqual(['kilo_user_id', 'created_at', 'amount_microdollars']);
  const indexedRows = rows.filter(
    row =>
      matchesDeclaredPredicate(index.where?.sql ?? null, row) &&
      row.kilo_user_id === owner &&
      row.organization_id === null &&
      row.created_at >= startInclusiveIso &&
      row.created_at < endExclusiveIso
  );
  return indexedRows.reduce((total, row) => total + Math.abs(row.amount_microdollars), 0);
}

function orgPaidCreditWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  organizationId: string
) {
  expect(index.columns).toEqual(['organization_id']);
  return rows.filter(
    row =>
      matchesDeclaredPredicate(index.where?.sql ?? null, row) &&
      row.organization_id === organizationId
  ).length;
}

describe('credit transactions KiloPass and organization balance indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    expect(indexes.get('IDX_credit_transactions_user_kiloclaw_deductions_created')).toEqual({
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
        sql: '"credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = FALSE AND "credit_transactions"."amount_microdollars" > 0',
        params: [],
      },
    });
  });

  it('keeps every existing credit_transactions index unchanged', () => {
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
      'IDX_credit_transactions_source_transaction_id',
      'IDX_credit_transactions_unique_category',
      'IDX_credit_transactions_user_refund_principal',
      'IDX_credit_transactions_org_refund_principal',
      'IDX_credit_transactions_user_kiloclaw_deductions_created',
      'IDX_credit_transactions_org_paid_positive',
    ]);
    expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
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
    expect(entry.idx).toBe(500);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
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
        path.join(
          migrationsDir,
          'meta',
          `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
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
    expect(indexes).toContain('IDX_credit_transactions_user_kiloclaw_deductions_created');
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_user_kiloclaw_deductions_created";',
      'CREATE INDEX CONCURRENTLY "IDX_credit_transactions_user_kiloclaw_deductions_created" ON "credit_transactions" USING btree ("kilo_user_id","created_at","amount_microdollars") WHERE "credit_transactions"."organization_id" IS NULL AND "credit_transactions"."amount_microdollars" < 0 AND "credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_credit_transactions_org_paid_positive";',
      'CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_paid_positive" ON "credit_transactions" USING btree ("organization_id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = FALSE AND "credit_transactions"."amount_microdollars" > 0;',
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

  it('aligns the index predicates and ordering with the readers', () => {
    const kilopassSource = fs.readFileSync(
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
    expect(kilopassSource).toContain('eq(credit_transactions.kilo_user_id, params.kiloUserId)');
    expect(kilopassSource).toContain('isNull(credit_transactions.organization_id)');
    expect(kilopassSource).toContain('credit_transactions.amount_microdollars} < 0');
    expect(kilopassSource).toContain(
      "credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'"
    );
    expect(kilopassSource).toContain(
      'credit_transactions.created_at} >= ${params.startInclusiveIso}'
    );

    const accountAccessSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'worker-utils', 'src', 'account-access.ts'),
      'utf-8'
    );
    expect(accountAccessSource).toContain('paid.organization_id in ${organizationFamilyMemberIds}');
    expect(accountAccessSource).toContain('paid.is_free = false');
    expect(accountAccessSource).toContain('paid.amount_microdollars > 0');
  });

  it('prunes unrelated transaction history from both declared partial indexes', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `user-topup-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-01T00:00:${index.toString().padStart(5, '0')}Z`,
        credit_category: 'topup',
        amount_microdollars: 500,
        is_free: false,
      });
    }
    rows.push({
      id: 'user-host-1',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-02T00:00:00000Z',
      credit_category: 'kiloclaw-subscription-usage',
      amount_microdollars: -150,
      is_free: false,
    });
    rows.push({
      id: 'user-host-2',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-03T00:00:00000Z',
      credit_category: 'kiloclaw-subscription-usage',
      amount_microdollars: -250,
      is_free: false,
    });
    rows.push({
      id: 'user-host-outside-window',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2025-12-31T23:59:59000Z',
      credit_category: 'kiloclaw-subscription-usage',
      amount_microdollars: -900,
      is_free: false,
    });
    rows.push({
      id: 'org-host-on-user',
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      created_at: '2026-01-04T00:00:00000Z',
      credit_category: 'kiloclaw-subscription-usage',
      amount_microdollars: -300,
      is_free: false,
    });
    for (let index = 0; index < 500; index++) {
      rows.push({
        id: `org-free-${index.toString().padStart(5, '0')}`,
        kilo_user_id: `org-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-02-01T00:00:${index.toString().padStart(5, '0')}Z`,
        credit_category: 'free-grant',
        amount_microdollars: 100,
        is_free: true,
      });
    }
    rows.push({
      id: 'org-paid-1',
      kilo_user_id: 'org-user-paid',
      organization_id: 'org-1',
      created_at: '2026-02-02T00:00:00000Z',
      credit_category: 'topup',
      amount_microdollars: 1000,
      is_free: false,
    });
    rows.push({
      id: 'org-consumption-1',
      kilo_user_id: 'org-user-paid',
      organization_id: 'org-1',
      created_at: '2026-02-03T00:00:00000Z',
      credit_category: 'kpo:consumption:1',
      amount_microdollars: -50,
      is_free: false,
    });

    const indexes = indexDefinitions(schema.credit_transactions);
    const hostingIndex = indexes.get('IDX_credit_transactions_user_kiloclaw_deductions_created');
    const paidIndex = indexes.get('IDX_credit_transactions_org_paid_positive');
    if (!hostingIndex || !paidIndex) throw new Error('missing new credit_transactions index');

    const hostingTotal = kiloclawHostingWorkCount(
      hostingIndex,
      rows,
      'user-1',
      '2026-01-01T00:00:00000Z',
      '2026-02-01T00:00:00000Z'
    );
    const paidCount = orgPaidCreditWorkCount(paidIndex, rows, 'org-1');

    expect(rows).toHaveLength(1706);
    expect(hostingTotal).toBe(400);
    expect(paidCount).toBe(1);
  });
});
