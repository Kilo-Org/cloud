/**
 * Guards the three concurrent partial indexes on `coding_plan_subscriptions`:
 *
 * - `IDX_coding_plan_sub_installed_byok_key_id` supports the `ON DELETE SET
 *   NULL` foreign-key check from `byok_api_keys`.
 * - `IDX_coding_plan_sub_renewal_due` supports the hourly renewal sweep.
 * - `IDX_coding_plan_sub_cancel_due` supports the hourly period-end
 *   cancellation sweep.
 *
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0537_coding_plan_subscriptions_byok_and_billing_sweep_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const BYOK_INDEX = 'IDX_coding_plan_sub_installed_byok_key_id';
const RENEWAL_INDEX = 'IDX_coding_plan_sub_renewal_due';
const CANCEL_INDEX = 'IDX_coding_plan_sub_cancel_due';

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const name = index.config.name;
      if (!name) {
        throw new Error('index is missing a name');
      }
      const where = index.config.where;
      return [
        name,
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
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SubscriptionRow = {
  id: string;
  installed_byok_key_id: string | null;
  status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean;
  credit_renewal_at: string;
  current_period_end: string;
};

const SWEEP_LIMIT = 1000;

function planByokLookup(
  index: IndexDefinition,
  rows: SubscriptionRow[],
  byokKeyId: string
): { scannedRows: number } {
  const serves =
    index.columns[0]?.name === 'installed_byok_key_id' &&
    index.where !== null &&
    index.where.includes('"installed_byok_key_id" IS NOT NULL');
  if (!serves) return { scannedRows: rows.length };
  const matching = rows.filter(row => row.installed_byok_key_id === byokKeyId);
  return { scannedRows: matching.length };
}

function planRenewalSweep(
  index: IndexDefinition,
  rows: SubscriptionRow[],
  nowIso: string
): { scannedRows: number; sortedRows: number; total: number } {
  const eligible = rows.filter(
    row =>
      (row.status === 'active' || row.status === 'past_due') &&
      !row.cancel_at_period_end &&
      row.credit_renewal_at <= nowIso
  );
  const exactColumns =
    index.columns[0]?.name === 'credit_renewal_at' && index.columns[1]?.name === 'id';
  const partialPredicate =
    index.where !== null &&
    index.where.includes(`"status" IN ('active', 'past_due')`) &&
    index.where.includes('"cancel_at_period_end" = false');

  if (exactColumns && partialPredicate) {
    const scannedRows = eligible.slice(0, SWEEP_LIMIT).length;
    return { scannedRows, sortedRows: 0, total: scannedRows };
  }

  const scannedRows =
    index.columns[0]?.name === 'credit_renewal_at'
      ? rows.filter(row => row.credit_renewal_at <= nowIso).length
      : rows.length;
  const sortedRows = eligible.slice(0, SWEEP_LIMIT).length;
  return { scannedRows, sortedRows, total: scannedRows + sortedRows };
}

function planCancelSweep(
  index: IndexDefinition,
  rows: SubscriptionRow[],
  nowIso: string
): { scannedRows: number; sortedRows: number; total: number } {
  const eligible = rows.filter(
    row => row.status === 'active' && row.cancel_at_period_end && row.current_period_end <= nowIso
  );
  const exactColumns =
    index.columns[0]?.name === 'current_period_end' && index.columns[1]?.name === 'id';
  const partialPredicate =
    index.where !== null &&
    index.where.includes(`"status" = 'active'`) &&
    index.where.includes('"cancel_at_period_end" = true');

  if (exactColumns && partialPredicate) {
    const scannedRows = eligible.slice(0, SWEEP_LIMIT).length;
    return { scannedRows, sortedRows: 0, total: scannedRows };
  }

  const scannedRows = rows.length;
  const sortedRows = eligible.slice(0, SWEEP_LIMIT).length;
  return { scannedRows, sortedRows, total: scannedRows + sortedRows };
}

function bestIndex(
  indexes: Map<string, IndexDefinition>,
  score: (index: IndexDefinition) => number
): string {
  let bestName = '';
  let bestScore = Number.POSITIVE_INFINITY;
  for (const [name, index] of indexes) {
    const value = score(index);
    if (value < bestScore) {
      bestScore = value;
      bestName = name;
    }
  }
  return bestName;
}

describe('coding plan subscriptions byok and billing sweep indexes', () => {
  it('declares the three concurrent partial indexes', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    expect(indexes.get(BYOK_INDEX)).toEqual({
      columns: [{ name: 'installed_byok_key_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL`,
    });
    expect(indexes.get(RENEWAL_INDEX)).toEqual({
      columns: [
        { name: 'credit_renewal_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false`,
    });
    expect(indexes.get(CANCEL_INDEX)).toEqual({
      columns: [
        { name: 'current_period_end', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true`,
    });
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${BYOK_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${BYOK_INDEX}" ON "coding_plan_subscriptions" USING btree ("installed_byok_key_id") WHERE "coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${RENEWAL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RENEWAL_INDEX}" ON "coding_plan_subscriptions" USING btree ("credit_renewal_at","id") WHERE "coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CANCEL_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CANCEL_INDEX}" ON "coding_plan_subscriptions" USING btree ("current_period_end","id") WHERE "coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true;`,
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

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(537);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0536_bitbucket_code_review_grants_platform_integration_index');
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

    const snapshotIndexes = currentSnapshot.tables['public.coding_plan_subscriptions']?.indexes;
    if (!snapshotIndexes) throw new Error('missing coding_plan_subscriptions snapshot');
    const expectedWhere = new Map<string, string>([
      [BYOK_INDEX, `"coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL`],
      [
        RENEWAL_INDEX,
        `"coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false`,
      ],
      [
        CANCEL_INDEX,
        `"coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true`,
      ],
    ]);
    for (const [name, where] of expectedWhere) {
      const snapshotIndex = snapshotIndexes[name] as {
        name: string;
        isUnique: boolean;
        concurrently: boolean;
        where: string;
        method: string;
        columns: { expression: string }[];
      };
      expect(snapshotIndex.name).toBe(name);
      expect(snapshotIndex.isUnique).toBe(false);
      expect(snapshotIndex.concurrently).toBe(true);
      expect(snapshotIndex.method).toBe('btree');
      expect(snapshotIndex.where).toBe(where);
    }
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

  it('uses the partial indexes for FK lookups and sweeps without scans or sorts', () => {
    const nowIso = '2026-01-10T00:00:00.000Z';
    const rows: SubscriptionRow[] = [];
    for (let index = 0; index < 4990; index++) {
      rows.push({
        id: `canceled-${index.toString().padStart(4, '0')}`,
        installed_byok_key_id: null,
        status: 'canceled',
        cancel_at_period_end: false,
        credit_renewal_at: '2025-01-01T00:00:00.000Z',
        current_period_end: '2025-02-01T00:00:00.000Z',
      });
    }
    rows.push(
      {
        id: 'due-a',
        installed_byok_key_id: 'byok-key-1',
        status: 'active',
        cancel_at_period_end: false,
        credit_renewal_at: '2026-01-01T00:00:00.000Z',
        current_period_end: '2026-02-01T00:00:00.000Z',
      },
      {
        id: 'due-b',
        installed_byok_key_id: null,
        status: 'past_due',
        cancel_at_period_end: false,
        credit_renewal_at: '2026-01-02T00:00:00.000Z',
        current_period_end: '2026-02-02T00:00:00.000Z',
      },
      {
        id: 'renewal-future',
        installed_byok_key_id: null,
        status: 'active',
        cancel_at_period_end: false,
        credit_renewal_at: '2026-02-01T00:00:00.000Z',
        current_period_end: '2026-03-01T00:00:00.000Z',
      },
      {
        id: 'cancel-due',
        installed_byok_key_id: null,
        status: 'active',
        cancel_at_period_end: true,
        credit_renewal_at: '2026-02-01T00:00:00.000Z',
        current_period_end: '2026-01-05T00:00:00.000Z',
      },
      {
        id: 'cancel-future',
        installed_byok_key_id: null,
        status: 'active',
        cancel_at_period_end: true,
        credit_renewal_at: '2026-02-01T00:00:00.000Z',
        current_period_end: '2026-03-01T00:00:00.000Z',
      }
    );

    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    const byokIndex = indexes.get(BYOK_INDEX);
    const renewalIndex = indexes.get(RENEWAL_INDEX);
    const cancelIndex = indexes.get(CANCEL_INDEX);
    if (!byokIndex || !renewalIndex || !cancelIndex) {
      throw new Error('missing coding plan subscriptions index');
    }

    expect(planByokLookup(byokIndex, rows, 'byok-key-1').scannedRows).toBe(1);
    for (const [name, index] of indexes) {
      if (name === BYOK_INDEX) continue;
      expect(planByokLookup(index, rows, 'byok-key-1').scannedRows).toBe(rows.length);
    }
    expect(bestIndex(indexes, index => planByokLookup(index, rows, 'byok-key-1').scannedRows)).toBe(
      BYOK_INDEX
    );

    expect(planRenewalSweep(renewalIndex, rows, nowIso)).toEqual({
      scannedRows: 2,
      sortedRows: 0,
      total: 2,
    });
    const legacyRenewal = indexes.get('IDX_coding_plan_sub_renewal');
    if (!legacyRenewal) throw new Error('missing legacy renewal index');
    const legacyRenewalWork = planRenewalSweep(legacyRenewal, rows, nowIso);
    expect(legacyRenewalWork.scannedRows).toBeGreaterThan(rows.length - 10);
    expect(legacyRenewalWork.sortedRows).toBe(2);
    expect(bestIndex(indexes, index => planRenewalSweep(index, rows, nowIso).total)).toBe(
      RENEWAL_INDEX
    );

    expect(planCancelSweep(cancelIndex, rows, nowIso)).toEqual({
      scannedRows: 1,
      sortedRows: 0,
      total: 1,
    });
    for (const [name, index] of indexes) {
      if (name === CANCEL_INDEX) continue;
      expect(planCancelSweep(index, rows, nowIso)).toEqual({
        scannedRows: rows.length,
        sortedRows: 1,
        total: rows.length + 1,
      });
    }
    expect(bestIndex(indexes, index => planCancelSweep(index, rows, nowIso).total)).toBe(
      CANCEL_INDEX
    );
  });
});
