/**
 * Guards the concurrent partial indexes added to `coding_plan_subscriptions`:
 * the `installed_byok_key_id` foreign-key lookup and the two hourly billing
 * lifecycle sweeps. Like `migration-journal.test.ts` this reads the generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_coding_plan_subscriptions_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_MIGRATION_TAG = '0499_github_signing_kms';

const BYOK_KEY_INDEX = 'IDX_coding_plan_sub_installed_byok_key';
const DUE_RENEWALS_INDEX = 'IDX_coding_plan_sub_due_renewals';
const DUE_CANCEL_INDEX = 'IDX_coding_plan_sub_due_cancel_period_end';

const BYOK_KEY_WHERE = `"coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL`;
const DUE_RENEWALS_WHERE = `"coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false`;
const DUE_CANCEL_WHERE = `"coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true`;

type WhereQuery = { sql: string; params: unknown[] };
type IndexDefinition = {
  columns: { name: string; order: string; nulls: string }[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const definitions = new Map<string, IndexDefinition>();
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    definitions.set(name, {
      columns: index.config.columns.map(column => {
        const columnName = (column as { name?: unknown }).name;
        const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
        return {
          name: typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
          order: indexConfig?.order ?? 'asc',
          nulls: indexConfig?.nulls ?? 'last',
        };
      }),
      unique: index.config.unique,
      concurrently: index.config.concurrently,
      where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
    });
  }
  return definitions;
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readBillingLifecycleSource(): string {
  return fs.readFileSync(
    path.join(
      __dirname,
      '..',
      '..',
      '..',
      'apps',
      'web',
      'src',
      'lib',
      'coding-plans',
      'billing-lifecycle-cron.ts'
    ),
    'utf-8'
  );
}

type SubscriptionRow = {
  id: string;
  installed_byok_key_id: string | null;
  status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean;
  credit_renewal_at: string;
  current_period_end: string;
};

function historicalCanceledRows(count: number): SubscriptionRow[] {
  const rows: SubscriptionRow[] = [];
  for (let index = 0; index < count; index++) {
    rows.push({
      id: `canceled-${index}`,
      installed_byok_key_id: index === 0 ? 'deleted-key' : `old-key-${index}`,
      status: 'canceled',
      cancel_at_period_end: false,
      credit_renewal_at: '2026-01-01T00:00:00.000Z',
      current_period_end: '2026-01-15T00:00:00.000Z',
    });
  }
  return rows;
}

function dueRenewalRow(index: number): SubscriptionRow {
  return {
    id: `renewal-${index}`,
    installed_byok_key_id: null,
    status: index % 2 === 0 ? 'active' : 'past_due',
    cancel_at_period_end: false,
    credit_renewal_at: '2026-05-01T00:00:00.000Z',
    current_period_end: '2026-07-01T00:00:00.000Z',
  };
}

function dueCancelRow(index: number): SubscriptionRow {
  return {
    id: `cancel-due-${index}`,
    installed_byok_key_id: null,
    status: 'active',
    cancel_at_period_end: true,
    credit_renewal_at: '2026-07-01T00:00:00.000Z',
    current_period_end: '2026-05-15T00:00:00.000Z',
  };
}

function futureActiveRow(index: number): SubscriptionRow {
  return {
    id: `future-${index}`,
    installed_byok_key_id: null,
    status: 'active',
    cancel_at_period_end: false,
    credit_renewal_at: '2026-07-01T00:00:00.000Z',
    current_period_end: '2026-07-15T00:00:00.000Z',
  };
}

/**
 * Deterministic structural planner model for `ON DELETE SET NULL` on
 * `byok_api_keys(id)`: PostgreSQL must find rows whose `installed_byok_key_id`
 * equals the deleted key. A matching partial index narrows the lookup to those
 * rows; without one the referential-integrity trigger scans the whole table.
 */
function fkSetNullWork(
  indexes: Map<string, IndexDefinition>,
  rows: SubscriptionRow[],
  keyId: string
) {
  const matches = rows.filter(row => row.installed_byok_key_id === keyId).length;
  const sequentialScanWork = rows.length + matches;
  let best = { indexName: null as string | null, work: sequentialScanWork };
  for (const [name, index] of indexes) {
    if (index.columns[0]?.name !== 'installed_byok_key_id') continue;
    if (index.where === null || !index.where.sql.includes(BYOK_KEY_WHERE)) continue;
    const work = matches;
    if (work < best.work) best = { indexName: name, work };
  }
  return { ...best, matches, sequentialScanWork };
}

type SweepQuery = {
  timeColumn: 'credit_renewal_at' | 'current_period_end';
  nowIso: string;
  limit: number;
  matches: (row: SubscriptionRow) => boolean;
  requiredPredicates: string[];
};

/**
 * Deterministic structural planner model for the hourly sweeps. An index whose
 * leading key is the range column and whose predicate covers the query can
 * seek straight to due rows; an extra `id` key also satisfies the tie-breaker
 * order without a Top-N sort. Unfiltered indexes still range-scan every
 * historical canceled row whose timestamp is in the past.
 */
function sweepWork(
  indexes: Map<string, IndexDefinition>,
  rows: SubscriptionRow[],
  query: SweepQuery
) {
  const due = rows.filter(query.matches);
  const claimed = Math.min(due.length, query.limit);
  const sequentialScanWork = rows.length + due.length + rows.length;
  let best = { indexName: null as string | null, work: sequentialScanWork };
  for (const [name, index] of indexes) {
    if (index.columns[0]?.name !== query.timeColumn) continue;
    const sorted = index.columns[1]?.name === 'id';
    const whereSql = index.where?.sql ?? '';
    const coversPredicate =
      index.where !== null &&
      query.requiredPredicates.every(predicate => whereSql.includes(predicate));
    const scanned = coversPredicate
      ? due.length
      : rows.filter(row => row[query.timeColumn] <= query.nowIso).length;
    const heapFetches = due.length;
    const sortWork = sorted ? 0 : scanned;
    const work = scanned + heapFetches + sortWork;
    if (work < best.work) best = { indexName: name, work };
  }
  return { ...best, due: due.length, claimed, sequentialScanWork };
}

describe('coding plan subscriptions partial indexes', () => {
  it('declares the three concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);

    expect(indexes.get(BYOK_KEY_INDEX)).toEqual({
      columns: [{ name: 'installed_byok_key_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: BYOK_KEY_WHERE, params: [] },
    });
    expect(indexes.get(DUE_RENEWALS_INDEX)).toEqual({
      columns: [
        { name: 'credit_renewal_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: DUE_RENEWALS_WHERE, params: [] },
    });
    expect(indexes.get(DUE_CANCEL_INDEX)).toEqual({
      columns: [
        { name: 'current_period_end', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: DUE_CANCEL_WHERE, params: [] },
    });
  });

  it('preserves all existing indexes, constraints, and the byok foreign key', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    expect([...indexes.keys()]).toEqual(
      expect.arrayContaining([
        'UQ_coding_plan_sub_live_user_plan',
        'UQ_coding_plan_sub_live_user_provider',
        'IDX_coding_plan_sub_status',
        'IDX_coding_plan_sub_renewal',
        'IDX_coding_plan_sub_inventory',
        'IDX_coding_plan_sub_user_id',
        BYOK_KEY_INDEX,
        DUE_RENEWALS_INDEX,
        DUE_CANCEL_INDEX,
      ])
    );

    expect(indexes.get('IDX_coding_plan_sub_user_id')).toEqual({
      columns: [{ name: 'user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });

    const tableConfig = getTableConfig(schema.coding_plan_subscriptions);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'coding_plan_subscriptions_live_access_check',
      'coding_plan_subscriptions_status_check',
    ]);

    const byokForeignKey = tableConfig.foreignKeys.find(
      foreignKey => foreignKey.reference().foreignTable === schema.byok_api_keys
    );
    expect(byokForeignKey).toBeDefined();
    if (!byokForeignKey) throw new Error('missing byok_api_keys foreign key');
    const reference = byokForeignKey.reference();
    expect(reference.columns.map(column => column.name)).toEqual(['installed_byok_key_id']);
    expect(reference.foreignColumns.map(column => column.name)).toEqual(['id']);
    expect(byokForeignKey.onDelete).toBe('set null');
  });

  it('links the snapshot to the previous migration and records all three indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_MIGRATION_TAG);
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
      fs.readFileSync(path.join(migrationsDir, 'meta', '0500_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const snapshotIndexes = currentSnapshot.tables['public.coding_plan_subscriptions']?.indexes;
    if (!snapshotIndexes) throw new Error('missing coding_plan_subscriptions snapshot');

    expect(snapshotIndexes[BYOK_KEY_INDEX]).toEqual({
      name: BYOK_KEY_INDEX,
      columns: [
        { expression: 'installed_byok_key_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: BYOK_KEY_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes[DUE_RENEWALS_INDEX]).toEqual({
      name: DUE_RENEWALS_INDEX,
      columns: [
        { expression: 'credit_renewal_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: DUE_RENEWALS_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes[DUE_CANCEL_INDEX]).toEqual({
      name: DUE_CANCEL_INDEX,
      columns: [
        { expression: 'current_period_end', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: DUE_CANCEL_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${BYOK_KEY_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BYOK_KEY_INDEX}" ON "coding_plan_subscriptions" USING btree ("installed_byok_key_id") WHERE ${BYOK_KEY_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${DUE_RENEWALS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${DUE_RENEWALS_INDEX}" ON "coding_plan_subscriptions" USING btree ("credit_renewal_at","id") WHERE ${DUE_RENEWALS_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${DUE_CANCEL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${DUE_CANCEL_INDEX}" ON "coding_plan_subscriptions" USING btree ("current_period_end","id") WHERE ${DUE_CANCEL_WHERE};`,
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
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('aligns the keys and predicates with the billing lifecycle sweeps', () => {
    const billing = readBillingLifecycleSource();

    expect(billing).toContain(`eq(coding_plan_subscriptions.status, 'active')`);
    expect(billing).toContain('eq(coding_plan_subscriptions.cancel_at_period_end, true)');
    expect(billing).toContain('lte(coding_plan_subscriptions.current_period_end, nowIso)');
    expect(billing).toContain(
      'orderBy(asc(coding_plan_subscriptions.current_period_end), asc(coding_plan_subscriptions.id))'
    );
    expect(billing).toContain(`inArray(coding_plan_subscriptions.status, ['active', 'past_due'])`);
    expect(billing).toContain('eq(coding_plan_subscriptions.cancel_at_period_end, false)');
    expect(billing).toContain('lte(coding_plan_subscriptions.credit_renewal_at, nowIso)');
    expect(billing).toContain(
      'orderBy(asc(coding_plan_subscriptions.credit_renewal_at), asc(coding_plan_subscriptions.id))'
    );
    expect(billing).toContain('const BILLING_LIFECYCLE_SWEEP_LIMIT = 1_000;');
  });

  it('reduces structural work for FK deletes and both sweeps on canceled-heavy data', () => {
    const nowIso = '2026-06-01T00:00:00.000Z';
    const rows: SubscriptionRow[] = [
      ...historicalCanceledRows(5000),
      ...Array.from({ length: 20 }, (_, index) => dueRenewalRow(index)),
      ...Array.from({ length: 20 }, (_, index) => dueCancelRow(index)),
      ...Array.from({ length: 40 }, (_, index) => futureActiveRow(index)),
    ];
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);

    const fkWork = fkSetNullWork(indexes, rows, 'deleted-key');
    expect(fkWork.indexName).toBe(BYOK_KEY_INDEX);
    expect(fkWork.matches).toBe(1);
    expect(fkWork.work).toBe(1);
    expect(fkWork.sequentialScanWork).toBe(rows.length + 1);
    expect(fkWork.work * 10).toBeLessThan(fkWork.sequentialScanWork);

    const renewalWork = sweepWork(indexes, rows, {
      timeColumn: 'credit_renewal_at',
      nowIso,
      limit: 1000,
      matches: row =>
        (row.status === 'active' || row.status === 'past_due') &&
        !row.cancel_at_period_end &&
        row.credit_renewal_at <= nowIso,
      requiredPredicates: [
        `"coding_plan_subscriptions"."status" IN ('active', 'past_due')`,
        `"coding_plan_subscriptions"."cancel_at_period_end" = false`,
      ],
    });
    expect(renewalWork.indexName).toBe(DUE_RENEWALS_INDEX);
    expect(renewalWork.due).toBe(20);
    expect(renewalWork.claimed).toBe(20);
    expect(renewalWork.work).toBe(40);
    expect(renewalWork.work * 10).toBeLessThan(renewalWork.sequentialScanWork);

    const cancelWork = sweepWork(indexes, rows, {
      timeColumn: 'current_period_end',
      nowIso,
      limit: 1000,
      matches: row =>
        row.status === 'active' && row.cancel_at_period_end && row.current_period_end <= nowIso,
      requiredPredicates: [
        `"coding_plan_subscriptions"."status" = 'active'`,
        `"coding_plan_subscriptions"."cancel_at_period_end" = true`,
      ],
    });
    expect(cancelWork.indexName).toBe(DUE_CANCEL_INDEX);
    expect(cancelWork.due).toBe(20);
    expect(cancelWork.claimed).toBe(20);
    expect(cancelWork.work).toBe(40);
    expect(cancelWork.work * 10).toBeLessThan(cancelWork.sequentialScanWork);
  });
});
