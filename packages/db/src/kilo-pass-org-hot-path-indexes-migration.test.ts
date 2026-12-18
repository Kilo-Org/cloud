/**
 * Guards the three concurrent indexes added to the Kilo Pass organization
 * tables for the usage-recording snapshot lookup, ended-agreement/history reads
 * and the hourly pending-bonus repair scan. Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0513_kilo_pass_org_hot_path_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const AGREEMENTS_INDEX = 'IDX_kilo_pass_org_agreements_parent_created';
const CONTAINER_WINDOW_INDEX = 'IDX_kilo_pass_org_issuance_snapshots_container_window';
const PENDING_REPAIR_INDEX = 'IDX_kilo_pass_org_issuance_snapshots_pending_repair';
const PENDING_REPAIR_WHERE = `"kilo_pass_org_issuance_snapshots"."bonus_mode" = 'after_base' AND "kilo_pass_org_issuance_snapshots"."bonus_unlocked_at" IS NULL AND "kilo_pass_org_issuance_snapshots"."repair_completed_at" IS NULL`;

type WhereQuery = { sql: string; params: unknown[] };
type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map<string, IndexDefinition>(
    config.indexes.map(index => {
      const name = index.config.name;
      if (!name) throw new Error('index is missing a name');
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
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('kilo pass org hot-path indexes', () => {
  it('declares the three concurrent indexes in the schema', () => {
    const agreements = indexDefinitions(schema.kilo_pass_org_agreements);
    expect(agreements.get(AGREEMENTS_INDEX)).toEqual({
      columns: [
        { name: 'parent_organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });

    const snapshots = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);
    expect(snapshots.get(CONTAINER_WINDOW_INDEX)).toEqual({
      columns: [
        { name: 'allocation_container_organization_id', order: 'asc', nulls: 'last' },
        { name: 'window_end', order: 'asc', nulls: 'last' },
        { name: 'qualifying_spend_starts_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(snapshots.get(PENDING_REPAIR_INDEX)).toEqual({
      columns: [{ name: 'window_end', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: PENDING_REPAIR_WHERE, params: [] },
    });
  });

  it('keeps the existing kilo pass org indexes unchanged', () => {
    const agreements = indexDefinitions(schema.kilo_pass_org_agreements);
    expect([...agreements.keys()]).toEqual([
      'UQ_kilo_pass_org_agreements_one_non_ended_parent',
      'UQ_kilo_pass_org_agreements_provider_subscription',
      'UQ_kilo_pass_org_agreements_provider_seat_add_on_item',
      'UQ_kilo_pass_org_agreements_external_contract',
      'UQ_kilo_pass_org_agreements_activation_provider_event',
      'IDX_kilo_pass_org_agreements_processing',
      AGREEMENTS_INDEX,
    ]);

    const snapshots = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);
    expect([...snapshots.keys()]).toEqual([
      'UQ_kilo_pass_org_issuance_snapshots_base_credit_transaction',
      'UQ_kilo_pass_org_issuance_snapshots_bonus_credit_transaction',
      'IDX_kilo_pass_org_issuance_snapshots_window',
      CONTAINER_WINDOW_INDEX,
      PENDING_REPAIR_INDEX,
    ]);
  });

  it('chains migration 0513 to the 0512 snapshot and journal entry', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(513);
    if (!entry) throw new Error('missing journal entry');
    for (const prior of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0512_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0513_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.tables['public.kilo_pass_org_agreements']?.indexes[AGREEMENTS_INDEX]).toEqual({
      name: AGREEMENTS_INDEX,
      columns: [
        { expression: 'parent_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      snapshot.tables['public.kilo_pass_org_issuance_snapshots']?.indexes[CONTAINER_WINDOW_INDEX]
    ).toEqual({
      name: CONTAINER_WINDOW_INDEX,
      columns: [
        {
          expression: 'allocation_container_organization_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
        { expression: 'window_end', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'qualifying_spend_starts_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      snapshot.tables['public.kilo_pass_org_issuance_snapshots']?.indexes[PENDING_REPAIR_INDEX]
    ).toEqual({
      name: PENDING_REPAIR_INDEX,
      columns: [{ expression: 'window_end', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: PENDING_REPAIR_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${AGREEMENTS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${AGREEMENTS_INDEX}" ON "kilo_pass_org_agreements" USING btree ("parent_organization_id","created_at" DESC NULLS FIRST);`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${CONTAINER_WINDOW_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${CONTAINER_WINDOW_INDEX}" ON "kilo_pass_org_issuance_snapshots" USING btree ("allocation_container_organization_id","window_end","qualifying_spend_starts_at");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${PENDING_REPAIR_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PENDING_REPAIR_INDEX}" ON "kilo_pass_org_issuance_snapshots" USING btree ("window_end") WHERE ${PENDING_REPAIR_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
    expect(sql.indexOf('BEGIN;')).toBeGreaterThan(sql.lastIndexOf('CREATE INDEX CONCURRENTLY'));
  });

  it('reduces usage-recording snapshot lookups to the organization window range', () => {
    type SnapshotRow = {
      organization_id: string;
      window_end: string;
      qualifying_spend_starts_at: string;
    };
    const day = 24 * 60 * 60 * 1000;
    const start = Date.UTC(2026, 0, 1);
    const rows: SnapshotRow[] = [];
    for (let organization = 0; organization < 20; organization++) {
      for (let window = 0; window < 200; window++) {
        rows.push({
          organization_id: `org-${organization}`,
          window_end: new Date(start + (window + 1) * day).toISOString(),
          qualifying_spend_starts_at: new Date(start + window * day).toISOString(),
        });
      }
    }
    const occurredAt = new Date(start + 199 * day + 12 * 60 * 60 * 1000).toISOString();
    const snapshotWork = (index: IndexDefinition | undefined) => {
      const usable =
        index !== undefined &&
        index.columns[0]?.name === 'allocation_container_organization_id' &&
        index.columns.some(column => column.name === 'window_end') &&
        index.columns.some(column => column.name === 'qualifying_spend_starts_at');
      const candidate = usable
        ? rows.filter(row => row.organization_id === 'org-7' && row.window_end > occurredAt)
        : rows;
      const filteredOnIndex =
        usable && candidate.every(row => row.qualifying_spend_starts_at <= occurredAt)
          ? candidate.length
          : 0;
      return {
        indexEntries: candidate.length,
        filteredOnIndex,
        total: usable ? candidate.length : rows.length * 2,
      };
    };

    const indexes = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);
    const optimized = snapshotWork(indexes.get(CONTAINER_WINDOW_INDEX));
    expect(optimized).toEqual({ indexEntries: 1, filteredOnIndex: 1, total: 1 });

    const withoutIndex = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== CONTAINER_WINDOW_INDEX)
        .map(([, index]) => snapshotWork(index).total)
    );
    expect(withoutIndex).toBeGreaterThan(optimized.total * 100);
  });

  it('reduces ended-agreement and history reads to an ordered parent lookup', () => {
    type AgreementRow = { parent_organization_id: string; created_at: string; state: string };
    const rows: AgreementRow[] = [];
    for (let organization = 0; organization < 20; organization++) {
      for (let agreement = 0; agreement < 100; agreement++) {
        rows.push({
          parent_organization_id: `org-${organization}`,
          created_at: `2026-01-${((agreement % 28) + 1).toString().padStart(2, '0')}T00:00:00Z`,
          state: agreement % 2 === 0 ? 'ended' : 'active',
        });
      }
    }
    const agreementWork = (index: IndexDefinition | undefined) => {
      const parentLed = index !== undefined && index.columns[0]?.name === 'parent_organization_id';
      const ordered =
        index !== undefined &&
        parentLed &&
        index.columns.some(
          column =>
            column.name === 'created_at' && column.order === 'desc' && column.nulls === 'first'
        );
      const scanCount = parentLed
        ? rows.filter(row => row.parent_organization_id === 'org-3').length
        : rows.length;
      const sortComparisons = ordered ? 0 : scanCount - 1;
      // Latest ended agreement is the fifth row for the organization.
      const probe = ordered ? 5 : scanCount;
      return { indexEntries: probe, sortComparisons, total: probe + sortComparisons };
    };

    const indexes = indexDefinitions(schema.kilo_pass_org_agreements);
    const optimized = agreementWork(indexes.get(AGREEMENTS_INDEX));
    expect(optimized).toEqual({ indexEntries: 5, sortComparisons: 0, total: 5 });

    const withoutIndex = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== AGREEMENTS_INDEX)
        .map(([, index]) => agreementWork(index).total)
    );
    expect(withoutIndex).toBeGreaterThan(optimized.total * 10);
  });

  it('reduces pending bonus repair scans to eligible after-base rows in window order', () => {
    type RepairRow = {
      window_end: string;
      bonus_mode: string;
      bonus_unlocked_at: string | null;
      repair_completed_at: string | null;
    };
    const rows: RepairRow[] = [];
    for (let row = 0; row < 5000; row++) {
      rows.push({
        window_end: `2026-01-${((row % 28) + 1).toString().padStart(2, '0')}T00:00:00Z`,
        bonus_mode: row % 10 === 0 ? 'after_base' : row % 10 === 1 ? 'upfront' : 'after_base',
        bonus_unlocked_at: row % 3 === 0 ? null : '2026-02-01T00:00:00Z',
        repair_completed_at: row % 7 === 0 ? null : '2026-03-01T00:00:00Z',
      });
    }
    const pendingPredicate = (row: RepairRow) =>
      row.bonus_mode === 'after_base' &&
      row.bonus_unlocked_at === null &&
      row.repair_completed_at === null;
    const repairWork = (index: IndexDefinition | undefined) => {
      const partial =
        index !== undefined &&
        index.where?.sql === PENDING_REPAIR_WHERE &&
        index.where.params.length === 0;
      const ordered = index !== undefined && index.columns[0]?.name === 'window_end';
      const eligible = rows.filter(pendingPredicate);
      const candidates = partial ? eligible : rows;
      const sortComparisons = ordered ? 0 : Math.max(0, candidates.length - 1);
      return {
        indexEntries: candidates.length,
        sortComparisons,
        total: candidates.length + sortComparisons,
      };
    };

    const indexes = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);
    const optimized = repairWork(indexes.get(PENDING_REPAIR_INDEX));
    expect(optimized.sortComparisons).toBe(0);
    expect(repairWork(indexes.get(CONTAINER_WINDOW_INDEX)).total).toBeGreaterThan(
      optimized.total * 5
    );

    const withoutIndex = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== PENDING_REPAIR_INDEX)
        .map(([, index]) => repairWork(index).total)
    );
    expect(withoutIndex).toBeGreaterThan(optimized.total * 5);
  });
});
