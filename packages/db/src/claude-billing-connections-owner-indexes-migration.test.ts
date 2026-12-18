/**
 * Guards the concurrent non-partial owner indexes on claude_billing_connections:
 * `IDX_claude_billing_connections_kilo_user_id_organization_id` on
 * `(kilo_user_id, organization_id)` and
 * `IDX_claude_billing_connections_organization_id_kilo_user_id` on
 * `(organization_id, kilo_user_id)`.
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

const MIGRATION_TAG = '0509_claude_billing_connections_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX_NAME = 'IDX_claude_billing_connections_kilo_user_id_organization_id';
const ORG_INDEX_NAME = 'IDX_claude_billing_connections_organization_id_kilo_user_id';

type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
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
          if (typeof columnName === 'string') return columnName;
          return dialect.sqlToQuery(column as SQL).sql;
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

type ConnectionRow = {
  id: string;
  kilo_user_id: string | null;
  organization_id: string | null;
  status: 'pending' | 'active' | 'removed';
  created_at: number;
};

type OwnerLookup = { kind: 'personal'; id: string } | { kind: 'organization'; id: string };

/**
 * Deterministic structural work model. A usable concurrent non-partial index
 * leading with the owner column turns the owner lookup into a bounded probe;
 * otherwise PostgreSQL scans every row of claude_billing_connections.
 */
function lookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ConnectionRow[],
  owner: OwnerLookup
): number {
  if (owner.kind === 'personal') {
    const index = indexes.get(USER_INDEX_NAME);
    const usable =
      index?.concurrently === true &&
      index.where === null &&
      index.columns[0] === 'kilo_user_id' &&
      index.columns[1] === 'organization_id';
    if (!usable) return rows.length * 2;
    return (
      rows.filter(row => row.kilo_user_id === owner.id && row.organization_id === null).length + 2
    );
  }
  const index = indexes.get(ORG_INDEX_NAME);
  const usable =
    index?.concurrently === true &&
    index.where === null &&
    index.columns[0] === 'organization_id' &&
    index.columns[1] === 'kilo_user_id';
  if (!usable) return rows.length * 2;
  return (
    rows.filter(row => row.organization_id === owner.id && row.kilo_user_id === null).length + 2
  );
}

function findOwnerConnection(rows: ConnectionRow[], owner: OwnerLookup): ConnectionRow | null {
  const candidates =
    owner.kind === 'personal'
      ? rows.filter(row => row.kilo_user_id === owner.id && row.organization_id === null)
      : rows.filter(row => row.organization_id === owner.id && row.kilo_user_id === null);
  candidates.sort(
    (a, b) =>
      Number(a.status === 'removed') - Number(b.status === 'removed') || a.created_at - b.created_at
  );
  return candidates[0] ?? null;
}

describe('claude_billing_connections owner indexes', () => {
  it('declares two non-partial concurrent non-unique owner indexes', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['organization_id', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps every existing index and constraint unchanged', () => {
    const tableConfig = getTableConfig(schema.claude_billing_connections);
    expect(tableConfig.indexes.map(index => index.config.name)).toEqual([
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
      USER_INDEX_NAME,
      ORG_INDEX_NAME,
    ]);
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: ['kilo_user_id'],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: ['organization_id'],
      unique: true,
      concurrently: true,
      where: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
    });
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'claude_billing_connections_owner_check',
      'claude_billing_connections_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(509);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0508_usage_hourly_repairs');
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
      tables: Record<
        string,
        { indexes: Record<string, { columns: { expression: string }[]; where?: string }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['public.claude_billing_connections'];
    expect(table?.indexes[USER_INDEX_NAME]).toMatchObject({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(table?.indexes[ORG_INDEX_NAME]).toMatchObject({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
      ],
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
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "claude_billing_connections" USING btree ("kilo_user_id","organization_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "claude_billing_connections" USING btree ("organization_id","kilo_user_id");`,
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

  it('matches the production owner lookups that use these indexes', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const storeSource = fs.readFileSync(
      path.join(root, 'packages/web-shared/src/lib/ai-gateway/claude-billing/store.ts'),
      'utf-8'
    );
    expect(storeSource).toContain('eq(kiloUserId, owner.kiloUserId), isNull(organizationId)');
    expect(storeSource).toContain('eq(organizationId, owner.organizationId), isNull(kiloUserId)');
    expect(storeSource).toContain('.where(claudeBillingOwnerWhere(owner))');
    expect(storeSource).toContain(
      'sql`${claude_billing_connections.status} = ${ClaudeBillingConnectionStatus.Removed}`'
    );
  });

  it('reduces structural lookup work while preserving removed-row semantics', () => {
    const rows: ConnectionRow[] = [];
    for (let user = 0; user < 100; user++) {
      for (let attempt = 0; attempt < 100; attempt++) {
        rows.push({
          id: `user-${user}-${attempt}`,
          kilo_user_id: `u${user}`,
          organization_id: null,
          status: attempt === 99 ? 'active' : 'removed',
          created_at: attempt,
        });
      }
    }
    for (let org = 0; org < 100; org++) {
      for (let attempt = 0; attempt < 100; attempt++) {
        rows.push({
          id: `org-${org}-${attempt}`,
          kilo_user_id: null,
          organization_id: `o${org}`,
          status: attempt === 0 ? 'removed' : 'active',
          created_at: attempt,
        });
      }
    }

    const indexes = indexDefinitions(schema.claude_billing_connections);
    let indexedWork = 0;
    let unindexedWork = 0;
    for (let owner = 0; owner < 100; owner++) {
      const personal: OwnerLookup = { kind: 'personal', id: `u${owner}` };
      const organization: OwnerLookup = { kind: 'organization', id: `o${owner}` };
      indexedWork += lookupWork(indexes, rows, personal);
      indexedWork += lookupWork(indexes, rows, organization);
      unindexedWork += lookupWork(new Map<string, DeclaredIndex>(), rows, personal);
      unindexedWork += lookupWork(new Map<string, DeclaredIndex>(), rows, organization);
    }
    expect(unindexedWork).toBe(rows.length * 2 * 200);
    expect(indexedWork).toBe((rows.length / 200 + 2) * 200);
    expect(indexedWork).toBeLessThan(unindexedWork / 10);

    const personal = findOwnerConnection(rows, { kind: 'personal', id: 'u42' });
    expect(personal).toMatchObject({
      id: 'user-42-99',
      status: 'active',
    });
    const organization = findOwnerConnection(rows, {
      kind: 'organization',
      id: 'o7',
    });
    expect(organization).toMatchObject({
      id: 'org-7-1',
      status: 'active',
    });

    const onlyRemovedRows: ConnectionRow[] = [
      {
        id: 'removed-only',
        kilo_user_id: 'u-removed',
        organization_id: null,
        status: 'removed',
        created_at: 1,
      },
    ];
    expect(
      findOwnerConnection(onlyRemovedRows, { kind: 'personal', id: 'u-removed' })
    ).toMatchObject({ id: 'removed-only', status: 'removed' });
  });
});
