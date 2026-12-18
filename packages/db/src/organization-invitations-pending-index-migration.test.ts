/**
 * Guards the concurrent partial covering index for pending organization
 * invitation reads:
 * `IDX_organization_invitations_pending_org_expires_role` on
 * `organization_invitations (organization_id, expires_at, role) WHERE accepted_at IS NULL`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0517_organization_invitations_pending_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_invitations_pending_org_expires_role';
const PENDING_WHERE = '"organization_invitations"."accepted_at" IS NULL';
const NOW = '2026-12-18T12:00:00.000Z';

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

type InvitationRow = {
  organization_id: string;
  role: string;
  accepted_at: string | null;
  expires_at: string;
};

type ScanWork = { indexEntries: number; heapFetches: number; total: number };
type ScanPlan = { rows: InvitationRow[]; work: ScanWork };

function isPendingCoveringIndex(index: DeclaredIndex): boolean {
  return (
    index.concurrently === true &&
    index.where?.sql === PENDING_WHERE &&
    index.columns.length === 3 &&
    index.columns[0]?.name === 'organization_id' &&
    index.columns[1]?.name === 'expires_at' &&
    index.columns[2]?.name === 'role'
  );
}

/**
 * Deterministic structural work model for the pending-invitation predicates.
 * The partial covering index excludes accepted rows at the index level,
 * range-seeks past expired rows, and answers the role filters from the index,
 * so work is proportional to live pending invitations with no heap fetches.
 * Legacy indexes scan historical rows and fetch the heap to recheck the
 * accepted/expires predicates.
 */
function planPendingInvitationScan(
  indexes: Map<string, DeclaredIndex>,
  rows: InvitationRow[],
  organizationIds: string[],
  now: string
): ScanPlan {
  const organizations = new Set(organizationIds);
  let best: ScanPlan | undefined;
  for (const index of indexes.values()) {
    const firstColumn = index.columns[0]?.name;
    let plan: ScanPlan;
    if (isPendingCoveringIndex(index)) {
      const matching = rows.filter(
        row =>
          organizations.has(row.organization_id) &&
          row.accepted_at === null &&
          row.expires_at > now
      );
      plan = {
        rows: matching,
        work: {
          indexEntries: matching.length,
          heapFetches: 0,
          total: matching.length + organizationIds.length,
        },
      };
    } else if (firstColumn === 'organization_id') {
      const matching = rows.filter(row => organizations.has(row.organization_id));
      plan = {
        rows: matching,
        work: {
          indexEntries: matching.length,
          heapFetches: matching.length,
          total: matching.length * 2 + organizationIds.length,
        },
      };
    } else if (firstColumn === 'expires_at') {
      const matching = rows.filter(row => row.expires_at > now);
      plan = {
        rows: matching,
        work: {
          indexEntries: matching.length,
          heapFetches: matching.length,
          total: matching.length * 2 + 1,
        },
      };
    } else {
      plan = {
        rows,
        work: {
          indexEntries: rows.length,
          heapFetches: rows.length,
          total: rows.length * 2 + 1,
        },
      };
    }
    if (!best || plan.work.total < best.work.total) best = plan;
  }
  if (!best) throw new Error('organization_invitations has no usable index');
  return best;
}

function queryInvitationCounts(
  rows: InvitationRow[],
  organizationIds: string[],
  now: string
): { organizationId: string; role: string; count: number }[] {
  const organizations = new Set(organizationIds);
  const counts = new Map<string, { organizationId: string; role: string; count: number }>();
  for (const row of rows) {
    if (!organizations.has(row.organization_id)) continue;
    if (row.accepted_at !== null) continue;
    if (row.expires_at <= now) continue;
    const key = `${row.organization_id}:${row.role}`;
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { organizationId: row.organization_id, role: row.role, count: 1 });
  }
  return [...counts.values()].sort(
    (left, right) =>
      left.organizationId.localeCompare(right.organizationId) ||
      left.role.localeCompare(right.role)
  );
}

function queryOrganizationSeatUsage(
  rows: InvitationRow[],
  organizationId: string,
  activeMembers: number,
  seatCount: number,
  now: string
): { used: number; total: number } {
  let pendingSeated = 0;
  for (const row of rows) {
    if (row.organization_id !== organizationId) continue;
    if (row.accepted_at !== null) continue;
    if (row.expires_at <= now) continue;
    if (row.role === 'billing_manager') continue;
    pendingSeated += 1;
  }
  return { used: activeMembers + pendingSeated, total: seatCount };
}

function historicalInvitationRows(): InvitationRow[] {
  const rows: InvitationRow[] = [];
  for (let organization = 0; organization < 8; organization++) {
    const organizationId = `org-${organization}`;
    for (let accepted = 0; accepted < 2000; accepted++) {
      rows.push({
        organization_id: organizationId,
        role: accepted % 2 === 0 ? 'member' : 'admin',
        accepted_at: '2026-12-17T08:00:00.000Z',
        expires_at: '2026-12-24T08:00:00.000Z',
      });
    }
    for (let acceptedExpired = 0; acceptedExpired < 300; acceptedExpired++) {
      rows.push({
        organization_id: organizationId,
        role: 'member',
        accepted_at: '2026-12-10T08:00:00.000Z',
        expires_at: '2026-12-17T08:00:00.000Z',
      });
    }
    for (let expired = 0; expired < 300; expired++) {
      rows.push({
        organization_id: organizationId,
        role: expired % 2 === 0 ? 'member' : 'billing_manager',
        accepted_at: null,
        expires_at: '2026-12-17T08:00:00.000Z',
      });
    }
    rows.push(
      {
        organization_id: organizationId,
        role: 'member',
        accepted_at: null,
        expires_at: '2026-12-25T08:00:00.000Z',
      },
      {
        organization_id: organizationId,
        role: 'admin',
        accepted_at: null,
        expires_at: '2026-12-26T08:00:00.000Z',
      },
      {
        organization_id: organizationId,
        role: 'billing_manager',
        accepted_at: null,
        expires_at: '2026-12-27T08:00:00.000Z',
      }
    );
  }
  return rows;
}

describe('organization invitations pending index migration', () => {
  it('declares the concurrent partial covering index', () => {
    const indexes = indexDefinitions(schema.organization_invitations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'expires_at', order: 'asc', nulls: 'last' },
        { name: 'role', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: PENDING_WHERE, params: [] },
    });
  });

  it('keeps every existing organization_invitations index unchanged', () => {
    const indexes = indexDefinitions(schema.organization_invitations);
    expect([...indexes.keys()]).toEqual([
      'UQ_organization_invitations_token',
      'UQ_organization_invitations_token_hash',
      'IDX_organization_invitations_org_id',
      'IDX_organization_invitations_email',
      'IDX_organization_invitations_expires_at',
      INDEX_NAME,
    ]);
    expect(indexes.get('UQ_organization_invitations_token')).toEqual({
      columns: [{ name: 'token', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_organization_invitations_token_hash')).toEqual({
      columns: [{ name: 'token_hash', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: {
        sql: '"organization_invitations"."token_hash" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('IDX_organization_invitations_org_id')).toEqual({
      columns: [{ name: 'organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_email')).toEqual({
      columns: [{ name: 'email', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_expires_at')).toEqual({
      columns: [{ name: 'expires_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(517);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0516_environment_secret_pins_partial_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.organization_invitations']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'role', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: PENDING_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_invitations" USING btree ("organization_id","expires_at","role") WHERE "organization_invitations"."accepted_at" IS NULL;`,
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

  it('reduces pending invitation reads to live index-only entries with identical results', () => {
    const rows = historicalInvitationRows();
    const indexes = indexDefinitions(schema.organization_invitations);
    const childIds = ['org-0', 'org-1', 'org-2', 'org-3'];
    const seatOrganization = 'org-1';

    const fullCounts = queryInvitationCounts(rows, childIds, NOW);
    const countsPlan = planPendingInvitationScan(indexes, rows, childIds, NOW);
    const indexedCounts = queryInvitationCounts(countsPlan.rows, childIds, NOW);
    expect(indexedCounts).toEqual(fullCounts);
    expect(indexedCounts).toEqual(
      childIds.flatMap(organizationId => [
        { organizationId, role: 'admin', count: 1 },
        { organizationId, role: 'billing_manager', count: 1 },
        { organizationId, role: 'member', count: 1 },
      ])
    );

    const activeMembers = 2;
    const seatCount = 25;
    const fullSeat = queryOrganizationSeatUsage(
      rows,
      seatOrganization,
      activeMembers,
      seatCount,
      NOW
    );
    const seatPlan = planPendingInvitationScan(indexes, rows, [seatOrganization], NOW);
    const indexedSeat = queryOrganizationSeatUsage(
      seatPlan.rows,
      seatOrganization,
      activeMembers,
      seatCount,
      NOW
    );
    expect(indexedSeat).toEqual(fullSeat);
    expect(indexedSeat).toEqual({ used: 4, total: 25 });

    expect(countsPlan.work).toEqual({
      indexEntries: childIds.length * 3,
      heapFetches: 0,
      total: childIds.length * 3 + childIds.length,
    });
    expect(seatPlan.work).toEqual({
      indexEntries: 3,
      heapFetches: 0,
      total: 3 + 1,
    });

    const legacyIndexes = new Map(indexes);
    legacyIndexes.delete(INDEX_NAME);
    const legacyCountsPlan = planPendingInvitationScan(legacyIndexes, rows, childIds, NOW);
    const legacySeatPlan = planPendingInvitationScan(
      legacyIndexes,
      rows,
      [seatOrganization],
      NOW
    );
    expect(legacyCountsPlan.work.heapFetches).toBeGreaterThan(10000);
    expect(legacySeatPlan.work.heapFetches).toBeGreaterThan(2500);
    expect(legacyCountsPlan.work.total).toBeGreaterThan(countsPlan.work.total * 1000);
    expect(legacySeatPlan.work.total).toBeGreaterThan(seatPlan.work.total * 1000);
  });
});
