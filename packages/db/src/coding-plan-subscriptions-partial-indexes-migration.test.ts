/**
 * Guards the three concurrent partial indexes on `coding_plan_subscriptions`:
 * `IDX_coding_plan_sub_installed_byok_key`,
 * `IDX_coding_plan_sub_renewal_due`, and `IDX_coding_plan_sub_cancel_due`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0495_coding_plan_subscriptions_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const BYOK_INDEX = 'IDX_coding_plan_sub_installed_byok_key';
const RENEWAL_INDEX = 'IDX_coding_plan_sub_renewal_due';
const CANCEL_INDEX = 'IDX_coding_plan_sub_cancel_due';

const BYOK_WHERE = `"coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL`;
const RENEWAL_WHERE = `"coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false`;
const CANCEL_WHERE = `"coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true`;

type IndexColumn = { name: string; order: string; nulls: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, IndexDefinition][] = [];
  for (const index of config.indexes) {
    const indexName = index.config.name;
    if (!indexName) throw new Error('index missing name');
    const where = index.config.where;
    entries.push([
      indexName,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
          return {
            name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where).sql : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SubscriptionRow = {
  id: number;
  installed_byok_key_id: string | null;
  status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean;
  credit_renewal_at: number;
  current_period_end: number;
};

type PlannerWork = {
  chosenIndex: string | null;
  indexProbes: number;
  heapFetches: number;
  rowsSorted: number;
  total: number;
};

const NOW = 1000;
const SWEEP_LIMIT = 300;
const TARGET_BYOK_KEY = 'key-target';

function buildRows(): SubscriptionRow[] {
  const rows: SubscriptionRow[] = [];
  let nextId = 0;
  const add = (count: number, make: (i: number) => Omit<SubscriptionRow, 'id'>) => {
    for (let i = 0; i < count; i++) {
      rows.push({ id: nextId++, ...make(i) });
    }
  };

  add(4000, i => ({
    installed_byok_key_id: null,
    status: 'canceled',
    cancel_at_period_end: false,
    credit_renewal_at: i % 600,
    current_period_end: i % 600,
  }));
  add(700, i => ({
    installed_byok_key_id: i < 2 ? TARGET_BYOK_KEY : null,
    status: 'active',
    cancel_at_period_end: false,
    credit_renewal_at: i,
    current_period_end: 5000,
  }));
  add(300, i => ({
    installed_byok_key_id: null,
    status: 'active',
    cancel_at_period_end: false,
    credit_renewal_at: NOW + 1 + i,
    current_period_end: 5000,
  }));
  add(200, i => ({
    installed_byok_key_id: i === 0 ? TARGET_BYOK_KEY : null,
    status: 'past_due',
    cancel_at_period_end: false,
    credit_renewal_at: i,
    current_period_end: 5000,
  }));
  add(100, i => ({
    installed_byok_key_id: null,
    status: 'past_due',
    cancel_at_period_end: false,
    credit_renewal_at: NOW + 1 + i,
    current_period_end: 5000,
  }));
  add(500, i => ({
    installed_byok_key_id: i < 2 ? TARGET_BYOK_KEY : null,
    status: 'active',
    cancel_at_period_end: true,
    credit_renewal_at: 5000,
    current_period_end: i,
  }));
  add(200, i => ({
    installed_byok_key_id: null,
    status: 'active',
    cancel_at_period_end: true,
    credit_renewal_at: 5000,
    current_period_end: NOW + 1 + i,
  }));
  return rows;
}

/**
 * Models the foreign-key lookup PostgreSQL performs when deleting a BYOK key
 * with ON DELETE SET NULL. Only an index led by `installed_byok_key_id` whose
 * predicate admits every non-null key avoids a full sequential scan.
 */
function planByokForeignKeyDelete(
  indexes: Map<string, IndexDefinition>,
  rows: SubscriptionRow[],
  keyId: string
): PlannerWork {
  const matches = rows.filter(row => row.installed_byok_key_id === keyId).length;
  let best: PlannerWork = {
    chosenIndex: null,
    indexProbes: 0,
    heapFetches: rows.length,
    rowsSorted: 0,
    total: rows.length,
  };
  for (const [name, index] of indexes) {
    if (index.columns[0]?.name !== 'installed_byok_key_id') continue;
    if (index.where !== null && index.where !== BYOK_WHERE) continue;
    const candidate: PlannerWork = {
      chosenIndex: name,
      indexProbes: matches,
      heapFetches: matches,
      rowsSorted: 0,
      total: matches * 2,
    };
    if (candidate.total < best.total) best = candidate;
  }
  return best;
}

/**
 * Models `sweepRenewals`: an ordered partial index scan over
 * `(credit_renewal_at, id)` stops at the LIMIT without scanning historical
 * canceled rows or sorting.
 */
function planRenewalSweep(
  indexes: Map<string, IndexDefinition>,
  rows: SubscriptionRow[],
  now: number,
  limit: number
): PlannerWork {
  const eligible = rows
    .filter(
      row =>
        (row.status === 'active' || row.status === 'past_due') &&
        !row.cancel_at_period_end &&
        row.credit_renewal_at <= now
    )
    .sort((a, b) => a.credit_renewal_at - b.credit_renewal_at || a.id - b.id);
  let best: PlannerWork = {
    chosenIndex: null,
    indexProbes: 0,
    heapFetches: rows.length,
    rowsSorted: eligible.length,
    total: rows.length + eligible.length,
  };
  for (const [name, index] of indexes) {
    const ordered =
      index.columns.length === 2 &&
      index.columns[0]?.name === 'credit_renewal_at' &&
      index.columns[0].order === 'asc' &&
      index.columns[1]?.name === 'id' &&
      index.columns[1].order === 'asc';
    if (!ordered) continue;
    if (index.where !== null && index.where !== RENEWAL_WHERE) continue;
    const work = Math.min(eligible.length, limit);
    const candidate: PlannerWork = {
      chosenIndex: name,
      indexProbes: work,
      heapFetches: work,
      rowsSorted: 0,
      total: work * 2,
    };
    if (candidate.total < best.total) best = candidate;
  }
  return best;
}

/**
 * Models `sweepCancelAtPeriodEnd`: an ordered partial index scan over
 * `(current_period_end, id)` stops at the LIMIT without scanning non-canceling
 * or historical rows or sorting.
 */
function planCancelSweep(
  indexes: Map<string, IndexDefinition>,
  rows: SubscriptionRow[],
  now: number,
  limit: number
): PlannerWork {
  const eligible = rows
    .filter(
      row => row.status === 'active' && row.cancel_at_period_end && row.current_period_end <= now
    )
    .sort((a, b) => a.current_period_end - b.current_period_end || a.id - b.id);
  let best: PlannerWork = {
    chosenIndex: null,
    indexProbes: 0,
    heapFetches: rows.length,
    rowsSorted: eligible.length,
    total: rows.length + eligible.length,
  };
  for (const [name, index] of indexes) {
    const ordered =
      index.columns.length === 2 &&
      index.columns[0]?.name === 'current_period_end' &&
      index.columns[0].order === 'asc' &&
      index.columns[1]?.name === 'id' &&
      index.columns[1].order === 'asc';
    if (!ordered) continue;
    if (index.where !== null && index.where !== CANCEL_WHERE) continue;
    const work = Math.min(eligible.length, limit);
    const candidate: PlannerWork = {
      chosenIndex: name,
      indexProbes: work,
      heapFetches: work,
      rowsSorted: 0,
      total: work * 2,
    };
    if (candidate.total < best.total) best = candidate;
  }
  return best;
}

describe('coding plan subscriptions partial indexes', () => {
  it('declares each concurrent partial index with the exact predicate and column order', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    expect(indexes.get(BYOK_INDEX)).toEqual({
      columns: [{ name: 'installed_byok_key_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: BYOK_WHERE,
    });
    expect(indexes.get(RENEWAL_INDEX)).toEqual({
      columns: [
        { name: 'credit_renewal_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: RENEWAL_WHERE,
    });
    expect(indexes.get(CANCEL_INDEX)).toEqual({
      columns: [
        { name: 'current_period_end', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: CANCEL_WHERE,
    });
  });

  it('keeps all prior indexes, foreign keys, and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    expect([...indexes.keys()]).toEqual(
      expect.arrayContaining([
        'UQ_coding_plan_sub_live_user_plan',
        'UQ_coding_plan_sub_live_user_provider',
        'IDX_coding_plan_sub_status',
        'IDX_coding_plan_sub_renewal',
        'IDX_coding_plan_sub_inventory',
        'IDX_coding_plan_sub_user_id',
        BYOK_INDEX,
        RENEWAL_INDEX,
        CANCEL_INDEX,
      ])
    );

    const tableConfig = getTableConfig(schema.coding_plan_subscriptions);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'coding_plan_subscriptions_live_access_check',
      'coding_plan_subscriptions_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records all three indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(495);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0494_device_session_realtime_closes_lookup_indexes');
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
    ) as {
      id: string;
      tables: Record<string, { foreignKeys: Record<string, unknown> }>;
    };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<
        string,
        { indexes: Record<string, unknown>; foreignKeys: Record<string, unknown> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.coding_plan_subscriptions']?.foreignKeys).toEqual(
      previousSnapshot.tables['public.coding_plan_subscriptions']?.foreignKeys
    );

    const snapshotIndexes = currentSnapshot.tables['public.coding_plan_subscriptions']?.indexes;
    expect(snapshotIndexes?.[BYOK_INDEX]).toEqual({
      name: BYOK_INDEX,
      columns: [
        { expression: 'installed_byok_key_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: BYOK_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes?.[RENEWAL_INDEX]).toEqual({
      name: RENEWAL_INDEX,
      columns: [
        { expression: 'credit_renewal_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: RENEWAL_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes?.[CANCEL_INDEX]).toEqual({
      name: CANCEL_INDEX,
      columns: [
        { expression: 'current_period_end', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: CANCEL_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${BYOK_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BYOK_INDEX}" ON "coding_plan_subscriptions" USING btree ("installed_byok_key_id") WHERE ${BYOK_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${RENEWAL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RENEWAL_INDEX}" ON "coding_plan_subscriptions" USING btree ("credit_renewal_at","id") WHERE ${RENEWAL_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CANCEL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CANCEL_INDEX}" ON "coding_plan_subscriptions" USING btree ("current_period_end","id") WHERE ${CANCEL_WHERE};`,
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

  it('serves FK deletes and both billing sweeps with deterministic bounded work', () => {
    const rows = buildRows();
    expect(rows).toHaveLength(6000);
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);

    const seqDelete = planByokForeignKeyDelete(new Map(), rows, TARGET_BYOK_KEY);
    const indexedDelete = planByokForeignKeyDelete(indexes, rows, TARGET_BYOK_KEY);
    expect(seqDelete.total).toBe(6000);
    expect(indexedDelete).toEqual({
      chosenIndex: BYOK_INDEX,
      indexProbes: 5,
      heapFetches: 5,
      rowsSorted: 0,
      total: 10,
    });

    const seqRenewal = planRenewalSweep(new Map(), rows, NOW, SWEEP_LIMIT);
    const indexedRenewal = planRenewalSweep(indexes, rows, NOW, SWEEP_LIMIT);
    expect(seqRenewal.total).toBe(6900);
    expect(indexedRenewal).toEqual({
      chosenIndex: RENEWAL_INDEX,
      indexProbes: 300,
      heapFetches: 300,
      rowsSorted: 0,
      total: 600,
    });

    const seqCancel = planCancelSweep(new Map(), rows, NOW, SWEEP_LIMIT);
    const indexedCancel = planCancelSweep(indexes, rows, NOW, SWEEP_LIMIT);
    expect(seqCancel.total).toBe(6500);
    expect(indexedCancel).toEqual({
      chosenIndex: CANCEL_INDEX,
      indexProbes: 300,
      heapFetches: 300,
      rowsSorted: 0,
      total: 600,
    });
  });
});
