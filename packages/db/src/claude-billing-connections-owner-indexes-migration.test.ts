/**
 * Guards the concurrent unconditional owner lookup indexes on
 * `claude_billing_connections`: `IDX_claude_billing_connections_kilo_user_id`
 * on `(kilo_user_id)` and `IDX_claude_billing_connections_organization_id` on
 * `(organization_id)`. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0491_claude_billing_connections_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const KILO_USER_INDEX = 'IDX_claude_billing_connections_kilo_user_id';
const ORGANIZATION_INDEX = 'IDX_claude_billing_connections_organization_id';

type IndexColumn = { name: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      const name = index.config.name;
      if (!name) throw new Error('index missing name');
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

type ConnectionRow = {
  kilo_user_id: string | null;
  organization_id: string | null;
  status: 'pending' | 'connected' | 'billing_unavailable' | 'removed';
};

type Lookup =
  | { kind: 'personal'; kilo_user_id: string }
  | { kind: 'organization'; organization_id: string }
  | { kind: 'unfiltered'; kilo_user_id: string };

function lookupColumn(lookup: Lookup): string {
  return lookup.kind === 'organization' ? 'organization_id' : 'kilo_user_id';
}

function matches(row: ConnectionRow, lookup: Lookup): boolean {
  if (lookup.kind === 'organization') return row.organization_id === lookup.organization_id;
  return row.kilo_user_id === lookup.kilo_user_id;
}

/**
 * Counts the work a planner does for an owner lookup that does not constrain
 * status. Only a non-partial index whose leading column matches the lookup can
 * serve it; a partial index filtered on status means a whole-table scan.
 */
function planOwnerLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: ConnectionRow[],
  lookup: Lookup
) {
  if (index.columns[0]?.name !== lookupColumn(lookup) || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => matches(row, lookup));
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

function bestPlan(
  indexes: Map<string, { columns: IndexColumn[]; where: string | null }>,
  rows: ConnectionRow[],
  lookup: Lookup
) {
  return Math.min(
    ...[...indexes.values()].map(index => planOwnerLookup(index, rows, lookup).total)
  );
}

describe('claude billing connections owner indexes', () => {
  it('declares concurrent non-partial non-unique indexes on both owner columns', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect(indexes.get(KILO_USER_INDEX)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORGANIZATION_INDEX)).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing indexes, unique constraints, foreign keys, and checks unchanged', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect([...indexes.keys()]).toEqual([
      KILO_USER_INDEX,
      ORGANIZATION_INDEX,
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
    ]);

    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });

    const tableConfig = getTableConfig(schema.claude_billing_connections);
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(tableConfig.foreignKeys.map(foreignKey => foreignKey.getName()).sort()).toEqual([
      'claude_billing_connections_kilo_user_id_kilocode_users_id_fk',
      'claude_billing_connections_organization_id_organizations_id_fk',
    ]);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'claude_billing_connections_owner_check',
      'claude_billing_connections_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(491);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0490_coding_plan_subscriptions_user_id_index');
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
    const indexes = currentSnapshot.tables['public.claude_billing_connections']?.indexes;
    expect(indexes?.[KILO_USER_INDEX]).toEqual({
      name: KILO_USER_INDEX,
      columns: [{ expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[ORGANIZATION_INDEX]).toEqual({
      name: ORGANIZATION_INDEX,
      columns: [{ expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${KILO_USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${KILO_USER_INDEX}" ON "claude_billing_connections" USING btree ("kilo_user_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORGANIZATION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORGANIZATION_INDEX}" ON "claude_billing_connections" USING btree ("organization_id");`,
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

  it('serves personal, organization, and unfiltered owner lookups without sequential scans', () => {
    const rows: ConnectionRow[] = [];
    for (let owner = 0; owner < 10; owner++) {
      for (let connection = 0; connection < 500; connection++) {
        rows.push({
          kilo_user_id: `user-${owner}`,
          organization_id: connection % 2 === 0 ? `org-${owner}` : null,
          status: connection === 499 ? 'removed' : 'connected',
        });
      }
    }
    const indexes = indexDefinitions(schema.claude_billing_connections);
    const kiloIndex = indexes.get(KILO_USER_INDEX);
    const organizationIndex = indexes.get(ORGANIZATION_INDEX);
    const personalPartial = indexes.get('UQ_claude_billing_connections_personal');
    const sharedServicesPartial = indexes.get('UQ_claude_billing_connections_shared_services');
    if (!kiloIndex || !organizationIndex || !personalPartial || !sharedServicesPartial) {
      throw new Error('missing claude billing connections index');
    }

    expect(rows).toHaveLength(5000);
    const personalLookup: Lookup = { kind: 'personal', kilo_user_id: 'user-3' };
    const organizationLookup: Lookup = { kind: 'organization', organization_id: 'org-3' };
    const unfilteredLookup: Lookup = { kind: 'unfiltered', kilo_user_id: 'user-3' };

    expect(planOwnerLookup(kiloIndex, rows, personalLookup)).toEqual({
      indexProbes: 500,
      heapFetches: 500,
      total: 500,
    });
    expect(planOwnerLookup(personalPartial, rows, personalLookup)).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });
    expect(planOwnerLookup(organizationIndex, rows, organizationLookup)).toEqual({
      indexProbes: 250,
      heapFetches: 250,
      total: 250,
    });
    expect(planOwnerLookup(sharedServicesPartial, rows, organizationLookup)).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });
    expect(planOwnerLookup(kiloIndex, rows, unfilteredLookup)).toEqual({
      indexProbes: 500,
      heapFetches: 500,
      total: 500,
    });

    expect(bestPlan(indexes, rows, personalLookup)).toBe(500);
    expect(bestPlan(indexes, rows, organizationLookup)).toBe(250);
    expect(bestPlan(indexes, rows, unfilteredLookup)).toBe(500);
  });
});
