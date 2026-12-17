/**
 * Guards the composite partial indexes for KiloPass state hosting deductions and
 * organization paid-credit checks:
 * `IDX_credit_transactions_user_kiloclaw_hosting_created` and
 * `IDX_credit_transactions_org_paid_positive`. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0501_credit_transactions_kilopass_and_org_balance_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCreditTransaction = {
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
    if (trimmed === '"credit_transactions"."credit_category" LIKE \'kiloclaw-subscription%\'') {
      return row.credit_category?.startsWith('kiloclaw-subscription') ?? false;
    }
    if (trimmed === '"credit_transactions"."is_free" = false') {
      return row.is_free === false;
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
  expect(index.columns[0]).toBe(ownerColumn);
  return indexedRows.length;
}

describe('credit transactions KiloPass and organization balance indexes', () => {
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

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(501);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0500_cloud_agent_pr_watch_activity_delivery_index');
    expect(entry.when).toBeGreaterThan(1797510000000);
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
      'CREATE INDEX CONCURRENTLY "IDX_credit_transactions_org_paid_positive" ON "credit_transactions" USING btree ("organization_id") WHERE "credit_transactions"."organization_id" IS NOT NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0;',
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

  it('prunes unrelated user and organization history from both partial indexes', () => {
    const rows: SyntheticCreditTransaction[] = [];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        kilo_user_id: 'user-1',
        organization_id: null,
        created_at: `2026-01-01T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: 500,
        credit_category: 'topup',
        is_free: true,
      });
    }
    rows.push({
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-02T00:00:00000Z',
      amount_microdollars: -100,
      credit_category: 'kiloclaw-subscription-state-hosting',
      is_free: false,
    });
    rows.push({
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-02T01:00:00000Z',
      amount_microdollars: -200,
      credit_category: 'kiloclaw-subscription-state-hosting',
      is_free: false,
    });
    rows.push({
      kilo_user_id: 'user-1',
      organization_id: null,
      created_at: '2026-01-02T02:00:00000Z',
      amount_microdollars: -999,
      credit_category: 'kpo:consumption:other',
      is_free: false,
    });
    rows.push({
      kilo_user_id: 'user-1',
      organization_id: 'org-1',
      created_at: '2026-01-02T03:00:00000Z',
      amount_microdollars: -500,
      credit_category: 'kiloclaw-subscription-state-hosting',
      is_free: false,
    });
    for (let index = 0; index < 500; index++) {
      rows.push({
        kilo_user_id: `org-user-${index}`,
        organization_id: 'org-1',
        created_at: `2026-02-01T00:00:${index.toString().padStart(5, '0')}Z`,
        amount_microdollars: -10,
        credit_category: 'kpo:consumption:agent',
        is_free: false,
      });
    }
    rows.push({
      kilo_user_id: 'org-user-paid',
      organization_id: 'org-1',
      created_at: '2026-02-02T00:00:00000Z',
      amount_microdollars: 1000,
      credit_category: 'topup',
      is_free: false,
    });
    rows.push({
      kilo_user_id: 'org-user-free',
      organization_id: 'org-1',
      created_at: '2026-02-02T01:00:00000Z',
      amount_microdollars: 1000,
      credit_category: 'grant',
      is_free: true,
    });

    const indexes = indexDefinitions(schema.credit_transactions);
    const userIndex = indexes.get('IDX_credit_transactions_user_kiloclaw_hosting_created');
    const orgIndex = indexes.get('IDX_credit_transactions_org_paid_positive');
    if (!userIndex || !orgIndex) throw new Error('missing new credit_transactions index');

    const userWorkCount = indexWorkCount(userIndex, rows, { type: 'user', id: 'user-1' });
    const orgWorkCount = indexWorkCount(orgIndex, rows, {
      type: 'organization',
      id: 'org-1',
    });

    expect(userWorkCount).toBe(2);
    expect(orgWorkCount).toBe(1);
  });
});
