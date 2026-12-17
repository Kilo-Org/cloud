/**
 * Guards the concurrent partial indexes for KiloPass hosting deduction lookups
 * (`IDX_credit_transactions_user_kiloclaw_hosting_created`) and organization
 * paid-credit existence checks (`IDX_credit_transactions_org_paid_positive`).
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0492_credit_transactions_kilo_pass_and_org_balance_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCreditTransaction = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  created_at: string;
  amount_microdollars: number;
  is_free: boolean;
  credit_category: string | null;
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
    if (trimmed === `"credit_transactions"."credit_category" LIKE 'kiloclaw-subscription%'`) {
      return (
        row.credit_category !== null && row.credit_category.startsWith('kiloclaw-subscription')
      );
    }
    if (trimmed === '"credit_transactions"."is_free" = false') {
      return row.is_free === false;
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function hostingWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  query: { kiloUserId: string; startInclusiveIso: string; endExclusiveIso: string }
) {
  expect(index.columns).toEqual(['kilo_user_id', 'created_at', 'amount_microdollars']);
  return rows
    .filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row))
    .filter(row => row.kilo_user_id === query.kiloUserId)
    .filter(
      row => row.created_at >= query.startInclusiveIso && row.created_at < query.endExclusiveIso
    ).length;
}

function orgPaidWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCreditTransaction[],
  organizationId: string
) {
  expect(index.columns).toEqual(['organization_id']);
  return rows
    .filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row))
    .filter(row => row.organization_id === organizationId).length;
}

describe('credit transactions state and balance indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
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

  it('keeps every pre-existing credit_transactions index unchanged', () => {
    const indexes = indexDefinitions(schema.credit_transactions);
    for (const name of [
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
    ]) {
      expect(indexes.has(name)).toBe(true);
    }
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
    expect(indexes.get('IDX_credit_transactions_source_transaction_id')).toEqual({
      columns: ['source_transaction_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_credit_transactions_unique_category')).toEqual({
      columns: ['kilo_user_id', 'credit_category'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"credit_transactions"."check_category_uniqueness" = TRUE',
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
    expect(entry.idx).toBe(492);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0491_bouncer_usage_event_outbox_retention_indexes');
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
    const indexes = currentSnapshot.tables['public.credit_transactions']?.indexes ?? {};
    expect(indexes['IDX_credit_transactions_user_kiloclaw_hosting_created']).toBeDefined();
    expect(indexes['IDX_credit_transactions_org_paid_positive']).toBeDefined();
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

  it('aligns both index predicates with their read paths', () => {
    const hostingSource = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/routers/kilo-pass-router.ts'),
      'utf-8'
    );
    expect(hostingSource).toContain('eq(credit_transactions.kilo_user_id, params.kiloUserId)');
    expect(hostingSource).toContain('isNull(credit_transactions.organization_id)');
    expect(hostingSource).toContain('sql`${credit_transactions.amount_microdollars} < 0`');
    expect(hostingSource).toContain(
      `sql\`\${credit_transactions.credit_category} LIKE 'kiloclaw-subscription%'\``
    );
    expect(hostingSource).toContain(
      'sql`${credit_transactions.created_at} >= ${params.startInclusiveIso}`'
    );
    expect(hostingSource).toContain(
      'sql`${credit_transactions.created_at} < ${params.endExclusiveIso}`'
    );

    const accessSource = fs.readFileSync(
      path.join(__dirname, '../../worker-utils/src/account-access.ts'),
      'utf-8'
    );
    expect(accessSource).toContain('from ${credit_transactions} paid');
    expect(accessSource).toContain('and paid.is_free = false');
    expect(accessSource).toContain('and paid.amount_microdollars > 0');
  });

  it('prunes non-matching owner history from the KiloPass hosting deduction index', () => {
    const rows: SyntheticCreditTransaction[] = [];
    rows.push({
      id: 'hosting-1',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-10T00:00:00.000Z',
      amount_microdollars: -150,
      is_free: false,
      credit_category: 'kiloclaw-subscription',
    });
    rows.push({
      id: 'hosting-2',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-15T00:00:00.000Z',
      amount_microdollars: -250,
      is_free: false,
      credit_category: 'kiloclaw-subscription-renewal',
    });
    rows.push({
      id: 'hosting-out-of-window',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2025-12-01T00:00:00.000Z',
      amount_microdollars: -500,
      is_free: false,
      credit_category: 'kiloclaw-subscription',
    });
    rows.push({
      id: 'positive-grant',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-11T00:00:00.000Z',
      amount_microdollars: 1000,
      is_free: false,
      credit_category: 'kiloclaw-subscription-grant',
    });
    rows.push({
      id: 'expiration',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-12T00:00:00.000Z',
      amount_microdollars: -1000,
      is_free: false,
      credit_category: 'expiration',
    });
    rows.push({
      id: 'organization-hosting',
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      created_at: '2026-01-13T00:00:00.000Z',
      amount_microdollars: -300,
      is_free: false,
      credit_category: 'kiloclaw-subscription',
    });
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `consumption-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-14T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: -1,
        is_free: false,
        credit_category: 'kpo:consumption:request',
      });
    }

    const index = indexDefinitions(schema.credit_transactions).get(
      'IDX_credit_transactions_user_kiloclaw_hosting_created'
    );
    if (!index) throw new Error('missing hosting index');

    const workCount = hostingWorkCount(index, rows, {
      kiloUserId: 'user-1',
      startInclusiveIso: '2026-01-01T00:00:00.000Z',
      endExclusiveIso: '2026-02-01T00:00:00.000Z',
    });

    expect(rows).toHaveLength(1206);
    expect(workCount).toBe(2);
  });

  it('prunes non-matching owner history from the organization paid-credit index', () => {
    const rows: SyntheticCreditTransaction[] = [];
    rows.push({
      id: 'org-paid-1',
      kilo_user_id: 'org-user-1',
      organization_id: 'org-1',
      created_at: '2026-01-10T00:00:00.000Z',
      amount_microdollars: 5000,
      is_free: false,
      credit_category: 'organization-topup',
    });
    rows.push({
      id: 'org-free-grant',
      kilo_user_id: 'org-user-1',
      organization_id: 'org-1',
      created_at: '2026-01-11T00:00:00.000Z',
      amount_microdollars: 2000,
      is_free: true,
      credit_category: 'organization-trial',
    });
    rows.push({
      id: 'org-expiration',
      kilo_user_id: 'org-user-1',
      organization_id: 'org-1',
      created_at: '2026-01-12T00:00:00.000Z',
      amount_microdollars: -5000,
      is_free: false,
      credit_category: 'expiration',
    });
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `org-consumption-${index.toString().padStart(5, '0')}`,
        kilo_user_id: 'org-user-1',
        organization_id: 'org-1',
        created_at: `2026-01-13T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: -1,
        is_free: false,
        credit_category: 'kpo:consumption:request',
      });
    }
    rows.push({
      id: 'personal-paid',
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-14T00:00:00.000Z',
      amount_microdollars: 5000,
      is_free: false,
      credit_category: 'personal-topup',
    });

    const index = indexDefinitions(schema.credit_transactions).get(
      'IDX_credit_transactions_org_paid_positive'
    );
    if (!index) throw new Error('missing organization paid index');

    const workCount = orgPaidWorkCount(index, rows, 'org-1');

    expect(rows).toHaveLength(604);
    expect(workCount).toBe(1);
  });
});
