/**
 * Guards the concurrent indexes added for organization Kilo Pass lookups and
 * bonus repair:
 * - `IDX_kilo_pass_org_agreements_parent_created` on
 *   `kilo_pass_org_agreements (parent_organization_id, created_at DESC NULLS FIRST)`
 *   for ended-agreement and billing-history reads.
 * - `IDX_kilo_pass_org_issuance_snapshots_container_window` on
 *   `kilo_pass_org_issuance_snapshots
 *   (allocation_container_organization_id, window_end, qualifying_spend_starts_at)`
 *   for active-window lookups under organization usage write locks.
 * - `IDX_kilo_pass_org_issuance_snapshots_pending_repair` on
 *   `kilo_pass_org_issuance_snapshots (window_end)` for pending after-base bonus
 *   repairs.
 * Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and pure work-count simulations only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0520_kilo_pass_org_lookup_and_repair_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const AGREEMENTS_PARENT_CREATED_INDEX = 'IDX_kilo_pass_org_agreements_parent_created';
const CONTAINER_WINDOW_INDEX = 'IDX_kilo_pass_org_issuance_snapshots_container_window';
const PENDING_REPAIR_INDEX = 'IDX_kilo_pass_org_issuance_snapshots_pending_repair';
const PENDING_REPAIR_WHERE =
  '"kilo_pass_org_issuance_snapshots"."bonus_mode" = \'after_base\' AND "kilo_pass_org_issuance_snapshots"."bonus_unlocked_at" IS NULL AND "kilo_pass_org_issuance_snapshots"."repair_completed_at" IS NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

const asc = (name: string): IndexColumn => ({ name, order: 'asc', nulls: 'last' });
const descNullsFirst = (name: string): IndexColumn => ({ name, order: 'desc', nulls: 'first' });
const snapshotColumn = (expression: string, asc: boolean, nulls: 'first' | 'last') => ({
  expression,
  isExpression: false,
  asc,
  nulls,
});

describe('kilo_pass_org lookup and repair indexes', () => {
  it('declares concurrent indexes supporting every organization Kilo Pass lookup', () => {
    const agreements = indexDefinitions(schema.kilo_pass_org_agreements);
    const snapshots = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);

    expect(agreements.get(AGREEMENTS_PARENT_CREATED_INDEX)).toEqual({
      columns: [asc('parent_organization_id'), descNullsFirst('created_at')],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(snapshots.get(CONTAINER_WINDOW_INDEX)).toEqual({
      columns: [
        asc('allocation_container_organization_id'),
        asc('window_end'),
        asc('qualifying_spend_starts_at'),
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(snapshots.get(PENDING_REPAIR_INDEX)).toEqual({
      columns: [asc('window_end')],
      unique: false,
      concurrently: true,
      where: { sql: PENDING_REPAIR_WHERE, params: [] },
    });
  });

  it('keeps existing kilo pass org indexes and constraints unchanged', () => {
    const agreements = indexDefinitions(schema.kilo_pass_org_agreements);
    const snapshots = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);

    expect(agreements.get('UQ_kilo_pass_org_agreements_one_non_ended_parent')).toEqual({
      columns: [asc('parent_organization_id')],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"kilo_pass_org_agreements"."state" <> 'ended'`,
        params: [],
      },
    });
    expect(agreements.get('IDX_kilo_pass_org_agreements_processing')).toEqual({
      columns: [asc('processing_condition')],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(snapshots.get('IDX_kilo_pass_org_issuance_snapshots_window')).toEqual({
      columns: [asc('agreement_id'), asc('window_start')],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(snapshots.get('UQ_kilo_pass_org_issuance_snapshots_base_credit_transaction')).toEqual({
      columns: [asc('base_credit_transaction_id')],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"kilo_pass_org_issuance_snapshots"."base_credit_transaction_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(520);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = readSnapshot(519);
    const snapshot = readSnapshot(520);
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    expect(
      snapshot.tables['public.kilo_pass_org_agreements']?.indexes[AGREEMENTS_PARENT_CREATED_INDEX]
    ).toEqual({
      name: AGREEMENTS_PARENT_CREATED_INDEX,
      columns: [
        snapshotColumn('parent_organization_id', true, 'last'),
        snapshotColumn('created_at', false, 'first'),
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
        snapshotColumn('allocation_container_organization_id', true, 'last'),
        snapshotColumn('window_end', true, 'last'),
        snapshotColumn('qualifying_spend_starts_at', true, 'last'),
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
      columns: [snapshotColumn('window_end', true, 'last')],
      isUnique: false,
      where: PENDING_REPAIR_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readJournal();
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      __dirname,
      'migrations',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${AGREEMENTS_PARENT_CREATED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${AGREEMENTS_PARENT_CREATED_INDEX}" ON "kilo_pass_org_agreements" USING btree ("parent_organization_id","created_at" DESC NULLS FIRST);`,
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
  });

  it('bounds index probes instead of full-table scans and sorts for all three query paths', () => {
    const agreementIndexes = indexDefinitions(schema.kilo_pass_org_agreements);
    const snapshotIndexes = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);

    // Path 1: usage recording resolves the active window for one organization.
    const containerIndex = snapshotIndexes.get(CONTAINER_WINDOW_INDEX);
    expect(containerIndex?.columns.map(column => column.name)).toEqual([
      'allocation_container_organization_id',
      'window_end',
      'qualifying_spend_starts_at',
    ]);

    type SnapshotRow = {
      id: number;
      org: string;
      windowEnd: number;
      startsAt: number;
      bonusMode: 'before_base' | 'after_base';
      bonusUnlockedAt: number | null;
      repairCompletedAt: number | null;
    };
    const now = 10_000;
    const snapshots: SnapshotRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      const pending = i >= 1_997;
      snapshots.push({
        id: i,
        org: i < 3 ? 'org-target' : `org-${i % 50}`,
        windowEnd: i < 3 ? now + 100 + i : now - 1_000 + i,
        startsAt: i < 3 ? now - 1_000 + i : now - 2_000,
        bonusMode: pending ? 'after_base' : 'before_base',
        bonusUnlockedAt: pending ? null : now - 5_000,
        repairCompletedAt: null,
      });
    }

    const activeRowsBaseline = (() => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of snapshots) {
        inspected += 1;
        if (row.org === 'org-target' && row.windowEnd > now) matches.push(row.id);
      }
      return { inspected, matches };
    })();
    const activeRowsOptimized = (() => {
      if (!containerIndex) {
        let inspected = 0;
        const matches: number[] = [];
        for (const row of snapshots) {
          inspected += 1;
          if (row.org === 'org-target' && row.windowEnd > now) matches.push(row.id);
        }
        return { inspected, matches };
      }
      const probe = snapshots.filter(row => row.org === 'org-target');
      let inspected = 0;
      const matches: number[] = [];
      for (const row of probe) {
        inspected += 1;
        if (row.windowEnd > now) matches.push(row.id);
      }
      return { inspected, matches };
    })();
    expect(activeRowsOptimized.matches).toEqual(activeRowsBaseline.matches);
    expect(activeRowsBaseline.inspected).toBe(2_000);
    expect(activeRowsOptimized.inspected).toBe(3);

    // Path 2: ended-agreement and billing-history reads filter one parent and
    // order by created_at DESC NULLS FIRST. The existing partial unique index
    // excludes ended rows, so a non-partial ordered index is required.
    const parentIndex = agreementIndexes.get(AGREEMENTS_PARENT_CREATED_INDEX);
    expect(parentIndex?.columns.map(column => column.name)).toEqual([
      'parent_organization_id',
      'created_at',
    ]);
    expect(parentIndex?.where).toBeNull();

    type AgreementRow = {
      id: number;
      parent: string;
      state: 'active' | 'ended';
      createdAt: number | null;
    };
    const agreements: AgreementRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      agreements.push({
        id: i,
        parent: i < 4 ? 'parent-target' : `parent-${i % 50}`,
        state:
          i < 4 ? (i === 3 || i % 2 === 0 ? 'ended' : 'active') : i % 3 === 0 ? 'ended' : 'active',
        createdAt: i < 4 ? (i === 3 ? null : now - i) : now - i,
      });
    }
    const compareDescNullsFirst = (a: AgreementRow, b: AgreementRow) => {
      if (a.createdAt === null && b.createdAt === null) return 0;
      if (a.createdAt === null) return -1;
      if (b.createdAt === null) return 1;
      return b.createdAt - a.createdAt;
    };
    const latestEndedBaseline = (() => {
      let inspected = 0;
      const matches: AgreementRow[] = [];
      for (const row of agreements) {
        inspected += 1;
        if (row.parent === 'parent-target' && row.state === 'ended') matches.push(row);
      }
      matches.sort(compareDescNullsFirst);
      return { inspected, latest: matches[0]?.id ?? null };
    })();
    const latestEndedOptimized = (() => {
      const probe = parentIndex ? agreements.filter(row => row.parent === 'parent-target') : [];
      let inspected = 0;
      let latest: AgreementRow | null = null;
      for (const row of probe) {
        inspected += 1;
        if (row.state !== 'ended') continue;
        if (latest === null || compareDescNullsFirst(row, latest) < 0) {
          latest = row;
        }
      }
      return {
        inspected: parentIndex ? inspected : agreements.length,
        latest: latest?.id ?? null,
      };
    })();
    expect(latestEndedOptimized.latest).toBe(latestEndedBaseline.latest);
    expect(latestEndedBaseline.latest).toBe(3);
    expect(latestEndedBaseline.inspected).toBe(2_000);
    expect(latestEndedOptimized.inspected).toBe(4);

    // Path 3: the hourly bonus-repair cron scans only pending after-base rows.
    const repairIndex = snapshotIndexes.get(PENDING_REPAIR_INDEX);
    expect(repairIndex?.where).toEqual({ sql: PENDING_REPAIR_WHERE, params: [] });

    const pendingBaseline = (() => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of snapshots) {
        inspected += 1;
        if (
          row.bonusMode === 'after_base' &&
          row.bonusUnlockedAt === null &&
          row.repairCompletedAt === null
        ) {
          matches.push(row.id);
        }
      }
      matches.sort((a, b) => a - b);
      return { inspected, matches };
    })();
    const pendingOptimized = (() => {
      const probe = repairIndex
        ? snapshots.filter(
            row =>
              row.bonusMode === 'after_base' &&
              row.bonusUnlockedAt === null &&
              row.repairCompletedAt === null
          )
        : snapshots;
      let inspected = 0;
      const matches: number[] = [];
      for (const row of probe) {
        inspected += 1;
        if (
          row.bonusMode === 'after_base' &&
          row.bonusUnlockedAt === null &&
          row.repairCompletedAt === null
        ) {
          matches.push(row.id);
        }
      }
      matches.sort((a, b) => a - b);
      return { inspected, matches };
    })();
    expect(pendingOptimized.matches).toEqual(pendingBaseline.matches);
    expect(pendingBaseline.matches).toEqual([1_997, 1_998, 1_999]);
    expect(pendingBaseline.inspected).toBe(2_000);
    expect(pendingOptimized.inspected).toBe(3);
  });
});
