/**
 * Guards the concurrent partial covering index on organization_invitations
 * (organization_id, expires_at, role) for pending invitations:
 * `IDX_organization_invitations_pending_org_expires_role`. Pending-invitation
 * count and seat-usage queries filter by organization_id, accepted_at IS NULL,
 * and expires_at > NOW() while projecting or filtering role. Existing indexes,
 * columns, and foreign keys must stay intact. Like migration-journal.test.ts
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

const MIGRATION_TAG = '0497_organization_invitations_pending_org_expires_role_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_invitations_pending_org_expires_role';
const INDEX_PREDICATE = `"organization_invitations"."accepted_at" IS NULL`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

type PendingInvitationRow = {
  organization_id: string;
  role: string;
  expires_at: number;
  accepted_at: number | null;
};

/**
 * Deterministic model of the pending-invitation count and seat-usage lookups:
 * visits only pending rows for the organization through the partial covering
 * index, versus scanning every historical invitation for the organization and
 * fetching heap tuples when role or accepted_at is missing from the index.
 */
function planPendingInvitationWork(
  index: { columns: string[]; where: WhereQuery | null },
  rows: PendingInvitationRow[],
  organizationId: string,
  now: number
) {
  const matching = rows.filter(
    row =>
      row.organization_id === organizationId && row.accepted_at === null && row.expires_at > now
  );
  if (index.columns[0] !== 'organization_id') {
    return { indexEntriesRead: rows.length, heapFetches: rows.length, total: rows.length * 2 };
  }

  if (index.where?.sql === INDEX_PREDICATE) {
    const pendingOrganizationRows = rows.filter(
      row => row.organization_id === organizationId && row.accepted_at === null
    );
    const coversQuery = index.columns.includes('expires_at') && index.columns.includes('role');
    const heapFetches = coversQuery ? 0 : matching.length;
    return {
      indexEntriesRead: pendingOrganizationRows.length,
      heapFetches,
      total: pendingOrganizationRows.length + heapFetches,
    };
  }

  const organizationRows = rows.filter(row => row.organization_id === organizationId);
  const coversQuery =
    index.columns.includes('expires_at') &&
    index.columns.includes('role') &&
    index.columns.includes('accepted_at');
  const heapFetches = coversQuery ? 0 : matching.length;
  return {
    indexEntriesRead: organizationRows.length,
    heapFetches,
    total: organizationRows.length + heapFetches,
  };
}

describe('organization_invitations pending covering index', () => {
  it('declares the concurrent partial covering index', () => {
    const indexes = indexDefinitions(schema.organization_invitations);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['organization_id', 'expires_at', 'role'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing organization_invitations indexes, columns, and foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.organization_invitations);

    expect(indexes.get('UQ_organization_invitations_token')).toEqual({
      columns: ['token'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_organization_invitations_token_hash')).toEqual({
      columns: ['token_hash'],
      unique: true,
      concurrently: true,
      where: { sql: `"organization_invitations"."token_hash" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('IDX_organization_invitations_org_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_email')).toEqual({
      columns: ['email'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.organization_invitations);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'organization_id',
      'email',
      'role',
      'invited_by',
      'token',
      'token_hash',
      'expires_at',
      'accepted_at',
      'authentication_requirement',
      'sso_source_organization_id',
      'updated_at',
      'created_at',
    ]);

    const foreignKey = tableConfig.foreignKeys.find(
      candidate => candidate.reference().foreignTable === schema.organizations
    );
    expect(foreignKey).toBeDefined();
    if (!foreignKey) throw new Error('missing organization_invitations foreign key');
    const reference = foreignKey.reference();
    expect(reference.foreignTable).toBe(schema.organizations);
    expect(reference.columns.map(column => column.name)).toEqual(['sso_source_organization_id']);
    expect(reference.foreignColumns.map(column => column.name)).toEqual(['id']);
    expect(foreignKey.onDelete).toBe('restrict');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0496_kilocode_users_user_numeric_id_covering_index');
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
    const invitationIndexes = currentSnapshot.tables['public.organization_invitations']?.indexes;
    expect(invitationIndexes?.[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'role', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INDEX_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(Object.keys(invitationIndexes ?? {})).toEqual(
      expect.arrayContaining([
        'UQ_organization_invitations_token',
        'UQ_organization_invitations_token_hash',
        'IDX_organization_invitations_org_id',
        'IDX_organization_invitations_email',
        'IDX_organization_invitations_expires_at',
        INDEX_NAME,
      ])
    );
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_invitations" USING btree ("organization_id","expires_at","role") WHERE ${INDEX_PREDICATE};`,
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

  it('aligns with pending invitation count and seat-usage query predicates', () => {
    const subOrganizations = readRepoFile(
      'apps/web/src/routers/organizations/organization-sub-organizations-router.ts'
    );
    expect(subOrganizations).toContain(
      'inArray(organization_invitations.organization_id, childIds)'
    );
    expect(subOrganizations).toContain('organization_invitations.role');
    expect(subOrganizations).toContain('isNull(organization_invitations.accepted_at)');
    expect(subOrganizations).toContain('gt(organization_invitations.expires_at, sql`NOW()`)');

    const seats = readRepoFile('apps/web/src/lib/organizations/organization-seats.ts');
    expect(seats).toContain('eq(organization_invitations.organization_id, organizationId)');
    expect(seats).toContain("ne(organization_invitations.role, 'billing_manager')");
    expect(seats).toContain('isNull(organization_invitations.accepted_at)');
    expect(seats).toContain('gt(organization_invitations.expires_at, sql`NOW()`)');

    const organizations = readRepoFile(
      'packages/web-shared/src/lib/organizations/organizations.ts'
    );
    expect(organizations).toContain('WHERE oi.organization_id = ${organizations.id}');
    expect(organizations).toContain('AND oi.accepted_at IS NULL');
    expect(organizations).toContain('AND oi.expires_at > NOW()');
    expect(organizations).toContain("AND oi.role != 'billing_manager'");
  });

  it('reduces pending invitation lookup work to an Index-Only Scan over pending rows', () => {
    const now = 1_000_000;
    const rows: PendingInvitationRow[] = [];
    for (let index = 0; index < 500; index++) {
      rows.push({
        organization_id: 'org-1',
        role: 'member',
        expires_at: now - 10_000,
        accepted_at: now - 20_000,
      });
    }
    for (let index = 0; index < 200; index++) {
      rows.push({
        organization_id: 'org-1',
        role: index % 2 === 0 ? 'member' : 'billing_manager',
        expires_at: now - 1_000,
        accepted_at: null,
      });
    }
    rows.push(
      {
        organization_id: 'org-1',
        role: 'billing_manager',
        expires_at: now + 10_000,
        accepted_at: null,
      },
      {
        organization_id: 'org-1',
        role: 'member',
        expires_at: now + 20_000,
        accepted_at: null,
      },
      {
        organization_id: 'org-1',
        role: 'member',
        expires_at: now + 30_000,
        accepted_at: null,
      }
    );

    const indexes = indexDefinitions(schema.organization_invitations);
    const pending = indexes.get(INDEX_NAME);
    const organizationOnly = indexes.get('IDX_organization_invitations_org_id');
    if (!pending || !organizationOnly) throw new Error('missing organization_invitations index');

    const pendingWork = planPendingInvitationWork(pending, rows, 'org-1', now);
    expect(pendingWork).toEqual({ indexEntriesRead: 203, heapFetches: 0, total: 203 });

    const organizationWork = planPendingInvitationWork(organizationOnly, rows, 'org-1', now);
    expect(organizationWork.indexEntriesRead).toBe(703);
    expect(organizationWork.total).toBeGreaterThan(pendingWork.total);

    const withoutRole = planPendingInvitationWork(
      { ...pending, columns: pending.columns.filter(column => column !== 'role') },
      rows,
      'org-1',
      now
    );
    expect(withoutRole).toEqual({ indexEntriesRead: 203, heapFetches: 3, total: 206 });
    expect(withoutRole.total).toBeGreaterThan(pendingWork.total);

    const withoutPredicate = planPendingInvitationWork(
      { ...pending, where: null },
      rows,
      'org-1',
      now
    );
    expect(withoutPredicate.indexEntriesRead).toBe(703);
    expect(withoutPredicate.total).toBeGreaterThan(pendingWork.total);

    const bestWork = Math.min(
      ...[...indexes.values()].map(
        index => planPendingInvitationWork(index, rows, 'org-1', now).total
      )
    );
    expect(bestWork).toBe(203);
  });
});
