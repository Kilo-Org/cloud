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
 * definitions, and production query source text only, so it runs without a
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
    expect(repairSource).toContain('bonus_mode = ${KiloPassOrgBonusMode.AfterBase}');
    expect(repairSource).toContain('bonus_unlocked_at IS NULL');
    expect(repairSource).toContain('repair_completed_at IS NULL');
    expect(repairSource).toContain('window_end < ${nowIso}::timestamptz');
    expect(repairSource).toContain('ORDER BY window_end ASC');
    expect(repairSource).toContain('LIMIT ${REPAIR_BATCH_SIZE}');
    expect(repairSource).toContain('FOR UPDATE SKIP LOCKED');
  });
});
