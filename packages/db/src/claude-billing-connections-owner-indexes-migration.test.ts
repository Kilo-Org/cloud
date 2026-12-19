/**
 * Guards the non-partial concurrent owner lookup indexes on
 * `claude_billing_connections`:
 * `IDX_claude_billing_connections_kilo_user_id` on `(kilo_user_id)` and
 * `IDX_claude_billing_connections_organization_id` on `(organization_id)`.
 *
 * Migration 0353 made the three owner unique indexes partial on
 * `status <> 'removed'`, so uncached fallback lookups in
 * `getClaudeBillingConnection()` cannot use them when they do not filter by
 * status. Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and parts of production sources only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0526_claude_billing_connections_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX_NAME = 'IDX_claude_billing_connections_kilo_user_id';
const ORG_INDEX_NAME = 'IDX_claude_billing_connections_organization_id';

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

type ConnectionRow = {
  id: number;
  kilo_user_id: string | null;
  organization_id: string | null;
  status: 'pending' | 'connected' | 'billing_unavailable' | 'removed';
};

type OwnerLookup =
  | { kind: 'personal'; kiloUserId: string }
  | { kind: 'organization'; organizationId: string };

/**
 * Deterministic structural work model for the uncached fallback query in
 * `getClaudeBillingConnection()`, which filters by owner columns without a
 * `status <> 'removed'` predicate. A non-partial owner index probes only the
 * O(log N) key path plus matching rows; otherwise PostgreSQL scans all N rows.
 */
function ownerLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ConnectionRow[],
  lookup: OwnerLookup
): { work: number; matches: number[] } {
  const ownerColumn = lookup.kind === 'personal' ? 'kilo_user_id' : 'organization_id';
  const ownerValue = lookup.kind === 'personal' ? lookup.kiloUserId : lookup.organizationId;
  const matchesRow = (row: ConnectionRow) =>
    lookup.kind === 'personal'
      ? row.kilo_user_id === ownerValue && row.organization_id === null
      : row.organization_id === ownerValue && row.kilo_user_id === null;

  const ownerIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.unique === false &&
      index.where === null &&
      index.columns.length === 1 &&
      index.columns[0]?.name === ownerColumn
  );
  const matches: number[] = [];
  if (ownerIndex) {
    for (const row of rows) {
      if (matchesRow(row)) matches.push(row.id);
    }
    const probeWork = Math.ceil(Math.log2(rows.length + 1)) + 1;
    return { work: probeWork + matches.length, matches };
  }

  for (const row of rows) {
    if (matchesRow(row)) matches.push(row.id);
  }
  return { work: rows.length, matches };
}

describe('claude_billing_connections owner lookup indexes', () => {
  it('declares non-partial concurrent owner indexes in the schema', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing unique and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect([...indexes.keys()]).toEqual([
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
      USER_INDEX_NAME,
      ORG_INDEX_NAME,
    ]);
    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
      ],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });

    const tableConfig = getTableConfig(schema.claude_billing_connections);
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(526);
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0525_restrict_usage_view_and_session_budget_roles');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0525_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0526_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.claude_billing_connections']?.indexes;
    for (const [name, column] of [
      [USER_INDEX_NAME, 'kilo_user_id'],
      [ORG_INDEX_NAME, 'organization_id'],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: [{ expression: column, isExpression: false, asc: true, nulls: 'last' }],
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "claude_billing_connections" USING btree ("kilo_user_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "claude_billing_connections" USING btree ("organization_id");`,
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

  it('matches the ungranted fallback lookup without a status predicate', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'packages/web-shared/src/lib/ai-gateway/claude-billing/store.ts'),
      'utf-8'
    );
    const ownerWhereStart = source.indexOf('function claudeBillingOwnerColumnsWhere(');
    const ownerWhereEnd = source.indexOf(
      'export function claudeBillingOwnerWhere',
      ownerWhereStart
    );
    expect(ownerWhereStart).toBeGreaterThanOrEqual(0);
    const ownerWhereBlock = source.slice(ownerWhereStart, ownerWhereEnd);
    expect(ownerWhereBlock).toContain("case 'personal':");
    expect(ownerWhereBlock).toContain(
      'return and(eq(kiloUserId, owner.kiloUserId), isNull(organizationId));'
    );
    expect(ownerWhereBlock).toContain(
      'return and(eq(organizationId, owner.organizationId), isNull(kiloUserId));'
    );
    expect(ownerWhereBlock).not.toContain('status');
  });

  it('reduces personal and organization fallback lookups from full scans to index probes', () => {
    const rows: ConnectionRow[] = [];
    for (let id = 0; id < 10_000; id++) {
      rows.push({
        id,
        kilo_user_id: `other-user-${id}`,
        organization_id: id % 2 === 0 ? null : `other-org-${id}`,
        status: id % 7 === 0 ? 'removed' : 'connected',
      });
    }
    rows.push(
      {
        id: 20_001,
        kilo_user_id: 'target-user',
        organization_id: null,
        status: 'removed',
      },
      {
        id: 20_002,
        kilo_user_id: 'target-user',
        organization_id: null,
        status: 'connected',
      },
      {
        id: 20_003,
        kilo_user_id: 'target-user',
        organization_id: 'retired-member-org',
        status: 'connected',
      },
      {
        id: 20_004,
        kilo_user_id: null,
        organization_id: 'target-org',
        status: 'connected',
      },
      {
        id: 20_005,
        kilo_user_id: null,
        organization_id: 'target-org',
        status: 'removed',
      },
      {
        id: 20_006,
        kilo_user_id: 'org-member-user',
        organization_id: 'target-org',
        status: 'connected',
      }
    );

    const indexes = indexDefinitions(schema.claude_billing_connections);
    const personalOwner: OwnerLookup = { kind: 'personal', kiloUserId: 'target-user' };
    const organizationOwner: OwnerLookup = {
      kind: 'organization',
      organizationId: 'target-org',
    };

    const personal = ownerLookupWork(indexes, rows, personalOwner);
    const organization = ownerLookupWork(indexes, rows, organizationOwner);
    const unindexedPersonal = ownerLookupWork(new Map(), rows, personalOwner);
    const unindexedOrganization = ownerLookupWork(new Map(), rows, organizationOwner);

    expect(personal.matches).toEqual([20_001, 20_002]);
    expect(organization.matches).toEqual([20_004, 20_005]);
    expect(unindexedPersonal.matches).toEqual(personal.matches);
    expect(unindexedOrganization.matches).toEqual(organization.matches);

    const probeWork = Math.ceil(Math.log2(rows.length + 1)) + 1;
    expect(personal.work).toBe(probeWork + personal.matches.length);
    expect(organization.work).toBe(probeWork + organization.matches.length);
    expect(unindexedPersonal.work).toBe(rows.length);
    expect(unindexedOrganization.work).toBe(rows.length);
    expect(personal.work).toBeLessThan(unindexedPersonal.work / 100);
    expect(organization.work).toBeLessThan(unindexedOrganization.work / 100);
  });
});
