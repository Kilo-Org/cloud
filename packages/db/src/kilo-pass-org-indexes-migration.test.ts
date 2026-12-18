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
 * definitions, production query source text, and pure work-count simulations
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  KiloPassOrgAgreementState,
  KiloPassOrgBonusMode,
  KiloPassOrgIssuanceKind,
} from './schema-types';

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
type ComparableValue = string | number | null;
type SnapshotRow = {
  id: number;
  org: string;
  windowStart: number;
  windowEnd: number;
  startsAt: number;
  kind: KiloPassOrgIssuanceKind;
  bonusMode: KiloPassOrgBonusMode;
  bonusUnlockedAt: number | null;
  repairCompletedAt: number | null;
};
type AgreementRow = {
  id: number;
  parent: string;
  state: KiloPassOrgAgreementState;
  createdAt: number;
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

function buildIndex<T>(
  rows: readonly T[],
  index: DeclaredIndex,
  valueOf: (row: T, column: string) => ComparableValue,
  matchesPartialPredicate: (row: T) => boolean = () => true
): T[] {
  return rows
    .filter(matchesPartialPredicate)
    .sort((left, right) => {
      for (const column of index.columns) {
        const leftValue = valueOf(left, column.name);
        const rightValue = valueOf(right, column.name);
        if (leftValue === rightValue) continue;
        if (leftValue === null) return column.nulls === 'first' ? -1 : 1;
        if (rightValue === null) return column.nulls === 'first' ? 1 : -1;
        const comparison = leftValue < rightValue ? -1 : 1;
        return column.order === 'desc' ? -comparison : comparison;
      }
      return 0;
    });
}

function lowerBound<T>(entries: readonly T[], isBeforeProbe: (entry: T) => boolean): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const entry = entries[middle];
    if (entry !== undefined && isBeforeProbe(entry)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function snapshotIndexValue(row: SnapshotRow, column: string): ComparableValue {
  if (column === 'allocation_container_organization_id') return row.org;
  if (column === 'window_end') return row.windowEnd;
  if (column === 'qualifying_spend_starts_at') return row.startsAt;
  throw new Error(`Unsupported snapshot index column: ${column}`);
}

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

    expect([...agreements.keys()]).toEqual([
      'UQ_kilo_pass_org_agreements_one_non_ended_parent',
      'UQ_kilo_pass_org_agreements_provider_subscription',
      'UQ_kilo_pass_org_agreements_provider_seat_add_on_item',
      'UQ_kilo_pass_org_agreements_external_contract',
      'UQ_kilo_pass_org_agreements_activation_provider_event',
      'IDX_kilo_pass_org_agreements_processing',
      AGREEMENTS_PARENT_CREATED_INDEX,
    ]);
    expect([...snapshots.keys()]).toEqual([
      'UQ_kilo_pass_org_issuance_snapshots_base_credit_transaction',
      'UQ_kilo_pass_org_issuance_snapshots_bonus_credit_transaction',
      'IDX_kilo_pass_org_issuance_snapshots_window',
      CONTAINER_WINDOW_INDEX,
      PENDING_REPAIR_INDEX,
    ]);

    expect(
      getTableConfig(schema.kilo_pass_org_agreements).uniqueConstraints.map(
        constraint => constraint.name
      )
    ).toEqual([]);
    expect(
      getTableConfig(schema.kilo_pass_org_issuance_snapshots).uniqueConstraints.map(
        constraint => constraint.name
      )
    ).toEqual(['UQ_kilo_pass_org_issuance_snapshots_container_window_tranche']);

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

  it('aligns the index predicates with the production query predicates', () => {
    const consumptionSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'worker-utils', 'src', 'organization-consumption.ts'),
      'utf-8'
    );
    expect(consumptionSource).toContain(
      'kilo_pass_org_issuance_snapshots.allocation_container_organization_id'
    );
    expect(consumptionSource).toContain('inArray(kilo_pass_org_issuance_snapshots.kind, [');
    expect(consumptionSource).toContain('KiloPassOrgIssuanceKind.Regular');
    expect(consumptionSource).toContain('KiloPassOrgIssuanceKind.Supplement');
    expect(consumptionSource).toContain('KiloPassOrgIssuanceKind.Bridge');
    expect(consumptionSource).toContain(
      'lte(kilo_pass_org_issuance_snapshots.qualifying_spend_starts_at, input.occurredAt)'
    );
    expect(consumptionSource).toContain(
      'gt(kilo_pass_org_issuance_snapshots.window_end, input.occurredAt)'
    );

    const serviceSource = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'lib',
        'kilo-pass-org',
        'service.ts'
      ),
      'utf-8'
    );
    expect(serviceSource).toContain(
      'eq(kilo_pass_org_agreements.parent_organization_id, organizationId)'
    );
    expect(serviceSource).toContain(
      'eq(kilo_pass_org_agreements.state, KiloPassOrgAgreementState.Ended)'
    );
    expect(serviceSource).toContain('orderBy(desc(kilo_pass_org_agreements.created_at))');

    const routerSource = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'routers',
        'organizations',
        'organization-kilo-pass-router.ts'
      ),
      'utf-8'
    );
    expect(routerSource).toContain(
      'eq(kilo_pass_org_agreements.parent_organization_id, input.organizationId)'
    );
    expect(routerSource).toContain('orderBy(desc(kilo_pass_org_agreements.created_at))');

    const repairSource = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'lib',
        'kilo-pass-org',
        'bonus-repair.ts'
      ),
      'utf-8'
    );
    expect(repairSource).toContain(
      'eq(kilo_pass_org_issuance_snapshots.bonus_mode, KiloPassOrgBonusMode.AfterBase)'
    );
    expect(repairSource).toContain('isNull(kilo_pass_org_issuance_snapshots.bonus_unlocked_at)');
    expect(repairSource).toContain(
      'isNull(kilo_pass_org_issuance_snapshots.repair_completed_at)'
    );
    expect(repairSource).toContain('lt(kilo_pass_org_issuance_snapshots.window_end, nowIso)');
    expect(repairSource).toContain('orderBy(asc(kilo_pass_org_issuance_snapshots.window_end))');
    expect(repairSource).toContain('limit(REPAIR_BATCH_SIZE)');
  });

  it('bounds index probes instead of full-table scans and sorts for all three query paths', () => {
    const agreementIndexes = indexDefinitions(schema.kilo_pass_org_agreements);
    const snapshotIndexes = indexDefinitions(schema.kilo_pass_org_issuance_snapshots);
    const containerIndex = snapshotIndexes.get(CONTAINER_WINDOW_INDEX);
    const parentIndex = agreementIndexes.get(AGREEMENTS_PARENT_CREATED_INDEX);
    const repairIndex = snapshotIndexes.get(PENDING_REPAIR_INDEX);
    if (!containerIndex || !parentIndex || !repairIndex) {
      throw new Error('missing declared kilo pass org index');
    }
    expect(containerIndex.columns.map(column => column.name)).toEqual([
      'allocation_container_organization_id',
      'window_end',
      'qualifying_spend_starts_at',
    ]);
    expect(parentIndex.columns.map(column => column.name)).toEqual([
      'parent_organization_id',
      'created_at',
    ]);
    expect(parentIndex.where).toBeNull();
    expect(repairIndex.where).toEqual({ sql: PENDING_REPAIR_WHERE, params: [] });

    const now = 10_000;
    const targetOrg = 'org-target';
    const repairBatchSize = 250;

    // Path 1: usage recording resolves active windows for one organization.
    const allowedKinds = new Set<KiloPassOrgIssuanceKind>([
      KiloPassOrgIssuanceKind.Regular,
      KiloPassOrgIssuanceKind.Supplement,
      KiloPassOrgIssuanceKind.Bridge,
    ]);
    const matchesActiveSnapshot = (row: SnapshotRow, org: string, occurredAt: number) =>
      row.org === org &&
      allowedKinds.has(row.kind) &&
      row.startsAt <= occurredAt &&
      row.windowEnd > occurredAt;

    // Path 3: bonus repair only touches pending after-base rows inside the
    // partial index and orders them by window_end.
    const matchesPendingRepairPartialPredicate = (row: SnapshotRow) =>
      row.bonusMode === KiloPassOrgBonusMode.AfterBase &&
      row.bonusUnlockedAt === null &&
      row.repairCompletedAt === null;

    const snapshots: SnapshotRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      if (i < 3) {
        const activeKinds = [
          KiloPassOrgIssuanceKind.Regular,
          KiloPassOrgIssuanceKind.Supplement,
          KiloPassOrgIssuanceKind.Bridge,
        ] as const;
        snapshots.push({
          id: i,
          org: targetOrg,
          windowStart: now - 2_000,
          windowEnd: now + 1_000 + i * 1_000,
          startsAt: now - 1_000 + i * 400,
          kind: activeKinds[i] ?? KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.Upfront,
          bonusUnlockedAt: now - 500,
          repairCompletedAt: null,
        });
      } else if (i === 3) {
        snapshots.push({
          id: i,
          org: targetOrg,
          windowStart: now - 2_000,
          windowEnd: now + 4_000,
          startsAt: now + 500,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.Upfront,
          bonusUnlockedAt: now - 500,
          repairCompletedAt: null,
        });
      } else if (i === 4) {
        snapshots.push({
          id: i,
          org: targetOrg,
          windowStart: now - 3_000,
          windowEnd: now - 1_000,
          startsAt: now - 2_500,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.Upfront,
          bonusUnlockedAt: now - 2_000,
          repairCompletedAt: null,
        });
      } else if (i >= 5 && i <= 7) {
        const windowEnd = i === 5 ? now - 100 : i === 6 ? now - 300 : now - 200;
        snapshots.push({
          id: i,
          org: `org-${i}`,
          windowStart: windowEnd - 1_000,
          windowEnd,
          startsAt: windowEnd - 500,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.AfterBase,
          bonusUnlockedAt: null,
          repairCompletedAt: null,
        });
      } else if (i === 8) {
        snapshots.push({
          id: i,
          org: `org-${i}`,
          windowStart: now - 1_000,
          windowEnd: now,
          startsAt: now - 500,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.AfterBase,
          bonusUnlockedAt: null,
          repairCompletedAt: null,
        });
      } else if (i === 9) {
        snapshots.push({
          id: i,
          org: `org-${i}`,
          windowStart: now + 100,
          windowEnd: now + 500,
          startsAt: now + 200,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.AfterBase,
          bonusUnlockedAt: null,
          repairCompletedAt: null,
        });
      } else if (i >= 1_997) {
        snapshots.push({
          id: i,
          org: `org-${i % 50}`,
          windowStart: now + 100,
          windowEnd: now + 1_000 + (i - 1_997),
          startsAt: now + 200,
          kind: KiloPassOrgIssuanceKind.Regular,
          bonusMode: KiloPassOrgBonusMode.AfterBase,
          bonusUnlockedAt: null,
          repairCompletedAt: null,
        });
      } else {
        const windowEnd = now - 100 + (i % 50);
        snapshots.push({
          id: i,
          org: `org-${i % 50}`,
          windowStart: now - 2_000,
          windowEnd,
          startsAt: now - 1_000,
          kind: i % 2 === 0 ? KiloPassOrgIssuanceKind.Regular : KiloPassOrgIssuanceKind.Bridge,
          bonusMode: KiloPassOrgBonusMode.Upfront,
          bonusUnlockedAt: now - 500,
          repairCompletedAt: null,
        });
      }
    }

    const activeBaseline = (() => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of snapshots) {
        inspected += 1;
        if (matchesActiveSnapshot(row, targetOrg, now)) matches.push(row.id);
      }
      matches.sort((left, right) => left - right);
      return { inspected, matches };
    })();
    const containerIndexEntries = buildIndex(snapshots, containerIndex, snapshotIndexValue);
    const activeOptimized = (() => {
      const probeStart = lowerBound(
        containerIndexEntries,
        row => row.org < targetOrg || (row.org === targetOrg && row.windowEnd <= now)
      );
      let inspected = 0;
      const matches: number[] = [];
      for (let index = probeStart; index < containerIndexEntries.length; index++) {
        const row = containerIndexEntries[index];
        if (!row || row.org !== targetOrg || row.windowEnd <= now) break;
        inspected += 1;
        if (matchesActiveSnapshot(row, targetOrg, now)) matches.push(row.id);
      }
      matches.sort((left, right) => left - right);
      return { inspected, matches };
    })();
    expect(activeOptimized.matches).toEqual(activeBaseline.matches);
    expect(activeBaseline.matches).toEqual([0, 1, 2]);
    expect(activeBaseline.inspected).toBe(2_000);
    expect(activeOptimized.inspected).toBe(4);

    // Path 2: ended-agreement and billing-history reads filter one parent and
    // order by created_at DESC NULLS FIRST. The existing partial unique index
    // excludes ended rows, so a non-partial ordered index is required.
    const targetParent = 'parent-target';
    const agreements: AgreementRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      if (i < 4) {
        const targetCreatedAt = [now - 100, now - 50, now - 200, now - 300] as const;
        agreements.push({
          id: i,
          parent: targetParent,
          state: i === 1 ? KiloPassOrgAgreementState.Active : KiloPassOrgAgreementState.Ended,
          createdAt: targetCreatedAt[i] ?? now,
        });
      } else {
        agreements.push({
          id: i,
          parent: `parent-${i % 50}`,
          state: i < 54 ? KiloPassOrgAgreementState.Active : KiloPassOrgAgreementState.Ended,
          createdAt: now - 1_000 - i,
        });
      }
    }
    const agreementIndexValue = (row: AgreementRow, column: string): ComparableValue => {
      if (column === 'parent_organization_id') return row.parent;
      if (column === 'created_at') return row.createdAt;
      throw new Error(`Unsupported agreement index column: ${column}`);
    };
    const parentIndexEntries = buildIndex(agreements, parentIndex, agreementIndexValue);
    const parentProbeStart = lowerBound(parentIndexEntries, row => row.parent < targetParent);

    const latestEndedBaseline = (() => {
      let inspected = 0;
      let latest: AgreementRow | null = null;
      for (const row of agreements) {
        inspected += 1;
        if (
          row.parent !== targetParent ||
          row.state !== KiloPassOrgAgreementState.Ended
        ) {
          continue;
        }
        if (latest === null || row.createdAt > latest.createdAt) latest = row;
      }
      return { inspected, latest: latest?.id ?? null };
    })();
    const latestEndedOptimized = (() => {
      let inspected = 0;
      let latest: AgreementRow | null = null;
      for (let index = parentProbeStart; index < parentIndexEntries.length; index++) {
        const row = parentIndexEntries[index];
        if (!row || row.parent !== targetParent) break;
        inspected += 1;
        if (row.state === KiloPassOrgAgreementState.Ended) {
          latest = row;
          break;
        }
      }
      return { inspected, latest: latest?.id ?? null };
    })();
    expect(latestEndedOptimized.latest).toBe(latestEndedBaseline.latest);
    expect(latestEndedBaseline.latest).toBe(0);
    expect(latestEndedBaseline.inspected).toBe(2_000);
    expect(latestEndedOptimized.inspected).toBe(2);

    const historyBaseline = (() => {
      let inspected = 0;
      const matches: AgreementRow[] = [];
      for (const row of agreements) {
        inspected += 1;
        if (row.parent === targetParent) matches.push(row);
      }
      matches.sort((left, right) => right.createdAt - left.createdAt);
      return { inspected, ids: matches.map(row => row.id) };
    })();
    const historyOptimized = (() => {
      let inspected = 0;
      const ids: number[] = [];
      for (let index = parentProbeStart; index < parentIndexEntries.length; index++) {
        const row = parentIndexEntries[index];
        if (!row || row.parent !== targetParent) break;
        inspected += 1;
        ids.push(row.id);
      }
      return { inspected, ids };
    })();
    expect(historyOptimized.ids).toEqual(historyBaseline.ids);
    expect(historyOptimized.ids).toEqual([1, 0, 2, 3]);
    expect(historyBaseline.inspected).toBe(2_000);
    expect(historyOptimized.inspected).toBe(4);

    // Path 3: the hourly bonus-repair cron scans only due pending after-base
    // rows from the partial index, ordered by window_end.
    const pendingIndexEntries = buildIndex(
      snapshots,
      repairIndex,
      snapshotIndexValue,
      matchesPendingRepairPartialPredicate
    );
    expect(pendingIndexEntries.length).toBeGreaterThan(3);

    const pendingBaseline = (() => {
      let inspected = 0;
      const matches: SnapshotRow[] = [];
      for (const row of snapshots) {
        inspected += 1;
        if (matchesPendingRepairPartialPredicate(row) && row.windowEnd < now) {
          matches.push(row);
        }
      }
      matches.sort((left, right) => left.windowEnd - right.windowEnd);
      return { inspected, ids: matches.map(row => row.id) };
    })();
    const pendingOptimized = (() => {
      let inspected = 0;
      const ids: number[] = [];
      for (const row of pendingIndexEntries) {
        if (row.windowEnd >= now) break;
        inspected += 1;
        ids.push(row.id);
        if (ids.length === repairBatchSize) break;
      }
      return { inspected, ids };
    })();
    expect(pendingOptimized.ids).toEqual(pendingBaseline.ids);
    expect(pendingBaseline.ids).toEqual([6, 7, 5]);
    expect(pendingBaseline.inspected).toBe(2_000);
    expect(pendingOptimized.inspected).toBe(3);
  });
});
