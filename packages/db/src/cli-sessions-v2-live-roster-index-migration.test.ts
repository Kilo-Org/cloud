/**
 * Guards the concurrent partial index for cli_sessions_v2 live-roster reads and
 * organization claim invalidation:
 * `IDX_cli_sessions_v2_live_roster` on
 * `cli_sessions_v2 (kilo_user_id, organization_id, live_roster_lease_expires_at)`
 * `WHERE live_roster_claim_incarnation IS NOT NULL`.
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

const MIGRATION_TAG = '0491_cli_sessions_v2_live_roster_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_live_roster';
const LIVE_ROSTER_PREDICATE = '"cli_sessions_v2"."live_roster_claim_incarnation" is not null';

type IndexColumn = { name: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const definitions: [string, IndexDefinition][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    definitions.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where).sql : null,
      },
    ]);
  }
  return new Map(definitions);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function isPartialClaimPredicate(where: string | null): boolean {
  if (where === null) return false;
  const normalized = where.toLowerCase();
  return (
    normalized.includes('live_roster_claim_incarnation') &&
    normalized.includes('is not null') &&
    !normalized.includes('live_roster_lease_expires_at')
  );
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  live_roster_claim_incarnation: string | null;
  live_roster_lease_expires_at: number | null;
  live_roster_fence: string;
  live_roster_claim_fence: string;
};

type ReadWork = { indexProbes: number; heapFetches: number; total: number };

const SEQ_SCAN_NO_INDEX = { indexProbes: 0, heapFetches: 0, total: 0 };

/**
 * Deterministic planner model for `readLiveRoster`: filters one owner, one exact
 * tenant (personal `organization_id IS NULL` or one organization), claimed rows
 * and an unexpired lease, then verifies the claim fence on the fetched row.
 */
function planReadLiveRoster(
  index: IndexDefinition | undefined,
  rows: SessionRow[],
  query: { kiloUserId: string; organizationId: string | null; now: number }
): ReadWork {
  const usable =
    index !== undefined &&
    isPartialClaimPredicate(index.where) &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'organization_id';
  if (!usable || !index) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }

  const hasLeaseColumn = index.columns.some(
    column => column.name === 'live_roster_lease_expires_at'
  );
  const tenantClaimed = rows.filter(
    row =>
      row.kilo_user_id === query.kiloUserId &&
      row.organization_id === query.organizationId &&
      row.live_roster_claim_incarnation !== null
  );
  const indexEntries = hasLeaseColumn
    ? tenantClaimed.filter(
        row =>
          row.live_roster_lease_expires_at !== null && row.live_roster_lease_expires_at > query.now
      )
    : tenantClaimed;
  const heapFetches = indexEntries.filter(
    row =>
      row.live_roster_lease_expires_at !== null &&
      row.live_roster_lease_expires_at > query.now &&
      row.live_roster_claim_fence === row.live_roster_fence
  ).length;
  return {
    indexProbes: indexEntries.length,
    heapFetches,
    total: indexEntries.length + heapFetches,
  };
}

/**
 * Deterministic planner model for `clearLiveRosterOrganizationClaims`, which
 * invalidates claimed rows for an owner and an organization (or parent/child
 * organization set) without filtering on the lease.
 */
function planClearOrganizationClaims(
  index: IndexDefinition | undefined,
  rows: SessionRow[],
  query: { kiloUserId: string; organizationIds: Set<string> }
): ReadWork {
  const usable =
    index !== undefined &&
    isPartialClaimPredicate(index.where) &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'organization_id';
  if (!usable || !index) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }

  const matching = rows.filter(
    row =>
      row.kilo_user_id === query.kiloUserId &&
      row.organization_id !== null &&
      query.organizationIds.has(row.organization_id) &&
      row.live_roster_claim_incarnation !== null
  );
  return {
    indexProbes: matching.length,
    heapFetches: matching.length,
    total: matching.length * 2,
  };
}

function bestPlan(
  indexes: Map<string, IndexDefinition>,
  plan: (index: IndexDefinition) => ReadWork,
  seqScan: ReadWork
): { name: string | null; work: ReadWork } {
  let best: { name: string | null; work: ReadWork } = { name: null, work: seqScan };
  for (const [name, index] of indexes) {
    const work = plan(index);
    if (work.total < best.work.total) best = { name, work };
  }
  return best;
}

const NOW = Date.parse('2026-12-17T00:00:00Z');
const FENCE = 'fence-current';
const EXPIRED = NOW - 60_000;
const LIVE = NOW + 60_000;

function buildSessionRows(): SessionRow[] {
  const rows: SessionRow[] = [];
  for (let user = 0; user < 5; user++) {
    const kiloUserId = `user-${user}`;
    for (let i = 0; i < 300; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: i % 3 === 0 ? null : i % 3 === 1 ? 'org-a' : 'org-b',
        live_roster_claim_incarnation: null,
        live_roster_lease_expires_at: null,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
    for (let i = 0; i < 50; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: null,
        live_roster_claim_incarnation: 'expired-connection',
        live_roster_lease_expires_at: EXPIRED,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
    for (let i = 0; i < 24; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: 'org-a',
        live_roster_claim_incarnation: 'expired-connection',
        live_roster_lease_expires_at: EXPIRED,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
    for (let i = 0; i < 9; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: null,
        live_roster_claim_incarnation: 'live-connection',
        live_roster_lease_expires_at: LIVE,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
    rows.push({
      kilo_user_id: kiloUserId,
      organization_id: null,
      live_roster_claim_incarnation: 'stale-fence-connection',
      live_roster_lease_expires_at: LIVE,
      live_roster_fence: FENCE,
      live_roster_claim_fence: 'fence-stale',
    });
    for (let i = 0; i < 4; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: 'org-a',
        live_roster_claim_incarnation: 'live-connection',
        live_roster_lease_expires_at: LIVE,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
    rows.push({
      kilo_user_id: kiloUserId,
      organization_id: 'org-a',
      live_roster_claim_incarnation: 'stale-fence-connection',
      live_roster_lease_expires_at: LIVE,
      live_roster_fence: FENCE,
      live_roster_claim_fence: 'fence-stale',
    });
    for (let i = 0; i < 2; i++) {
      rows.push({
        kilo_user_id: kiloUserId,
        organization_id: 'org-b',
        live_roster_claim_incarnation: 'live-connection',
        live_roster_lease_expires_at: LIVE,
        live_roster_fence: FENCE,
        live_roster_claim_fence: FENCE,
      });
    }
  }
  return rows;
}

describe('cli_sessions_v2 live roster index', () => {
  it('declares the concurrent partial index on kilo_user_id, organization_id and lease', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id' },
        { name: 'organization_id' },
        { name: 'live_roster_lease_expires_at' },
      ],
      unique: false,
      concurrently: true,
      where: LIVE_ROSTER_PREDICATE,
    });
  });

  it('keeps the existing indexes and table constraints unchanged', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual([
      'IDX_cli_sessions_v2_parent_session_id_kilo_user_id',
      'IDX_cli_sessions_v2_profile_id',
      'UQ_cli_sessions_v2_public_id',
      'UQ_cli_sessions_v2_cloud_agent_session_id',
      'IDX_cli_sessions_v2_organization_id',
      'IDX_cli_sessions_v2_user_updated',
      'IDX_cli_sessions_v2_user_activity',
      'IDX_cli_sessions_v2_briefing_activity',
      'IDX_cli_sessions_v2_user_created',
      'IDX_cli_sessions_v2_user_worktree_updated',
      'IDX_cli_sessions_v2_workspace_activity',
      'IDX_cli_sessions_v2_workspace_active',
      'cli_sessions_v2_git_url_branch_idx',
      'IDX_cli_sessions_v2_git_url_pr_number',
      INDEX_NAME,
    ]);

    expect(indexes.get('IDX_cli_sessions_v2_git_url_pr_number')).toEqual({
      columns: [{ name: 'git_url' }, { name: 'pr_number' }],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_cli_sessions_v2_user_updated')).toEqual({
      columns: [{ name: 'kilo_user_id' }, { name: 'updated_at' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    expect(tableConfig.primaryKeys.map(primaryKey => primaryKey.getName())).toEqual([
      'cli_sessions_v2_session_id_kilo_user_id_pk',
    ]);
    expect(tableConfig.foreignKeys.map(foreignKey => foreignKey.getName()).sort()).toEqual([
      'cli_sessions_v2_kilo_user_id_kilocode_users_id_fk',
      'cli_sessions_v2_organization_id_organizations_id_fk',
      'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      'cli_sessions_v2_profile_id_agent_environment_profiles_id_fk',
    ]);
    expect(tableConfig.uniqueConstraints).toEqual([]);
    expect(tableConfig.checks).toEqual([]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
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
    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'live_roster_lease_expires_at',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: LIVE_ROSTER_PREDICATE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","live_roster_lease_expires_at") WHERE "cli_sessions_v2"."live_roster_claim_incarnation" is not null;`,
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

  it('reduces readLiveRoster work for personal and organization rosters, including expired claims', () => {
    const rows = buildSessionRows();
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const index = indexes.get(INDEX_NAME);
    if (!index) throw new Error('missing live roster index');

    const personal = planReadLiveRoster(index, rows, {
      kiloUserId: 'user-2',
      organizationId: null,
      now: NOW,
    });
    // 9 live rows with the current fence and 1 live row with a stale fence;
    // the 50 expired claims for this owner/tenant are excluded by the B-tree
    // lease bound and never fetched.
    expect(personal).toEqual({ indexProbes: 10, heapFetches: 9, total: 19 });
    expect(
      planReadLiveRoster(undefined, rows, {
        kiloUserId: 'user-2',
        organizationId: null,
        now: NOW,
      }).total
    ).toBe(rows.length);

    const organization = planReadLiveRoster(index, rows, {
      kiloUserId: 'user-2',
      organizationId: 'org-a',
      now: NOW,
    });
    // 4 live rows with the current fence and 1 live row with a stale fence;
    // the 24 expired org-a claims are excluded by the lease bound.
    expect(organization).toEqual({ indexProbes: 5, heapFetches: 4, total: 9 });

    const bestPersonal = bestPlan(
      indexes,
      candidate =>
        planReadLiveRoster(candidate, rows, {
          kiloUserId: 'user-2',
          organizationId: null,
          now: NOW,
        }),
      { ...SEQ_SCAN_NO_INDEX, total: rows.length }
    );
    expect(bestPersonal).toEqual({ name: INDEX_NAME, work: personal });
    expect(bestPersonal.work.total).toBeLessThan(rows.length / 10);

    const bestOrganization = bestPlan(
      indexes,
      candidate =>
        planReadLiveRoster(candidate, rows, {
          kiloUserId: 'user-2',
          organizationId: 'org-a',
          now: NOW,
        }),
      { ...SEQ_SCAN_NO_INDEX, total: rows.length }
    );
    expect(bestOrganization).toEqual({ name: INDEX_NAME, work: organization });
    expect(bestOrganization.work.total).toBeLessThan(organization.total * 2);
  });

  it('reduces clearLiveRosterOrganizationClaims work for single and parent/child org invalidation', () => {
    const rows = buildSessionRows();
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const index = indexes.get(INDEX_NAME);
    if (!index) throw new Error('missing live roster index');

    const singleOrg = planClearOrganizationClaims(index, rows, {
      kiloUserId: 'user-2',
      organizationIds: new Set(['org-a']),
    });
    // All 29 claimed org-a rows (24 expired + 4 live + 1 stale fence) are
    // invalidated: the partial predicate covers claimed rows without a lease
    // filter, and the `(kilo_user_id, organization_id)` prefix seeks them.
    expect(singleOrg).toEqual({ indexProbes: 29, heapFetches: 29, total: 58 });
    expect(
      planClearOrganizationClaims(undefined, rows, {
        kiloUserId: 'user-2',
        organizationIds: new Set(['org-a']),
      }).total
    ).toBe(rows.length);

    const parentAndChild = planClearOrganizationClaims(index, rows, {
      kiloUserId: 'user-2',
      organizationIds: new Set(['org-a', 'org-b']),
    });
    // Adds the 2 live org-b claims; no other tenant has claimed rows for user-2.
    expect(parentAndChild).toEqual({ indexProbes: 31, heapFetches: 31, total: 62 });

    const best = bestPlan(
      indexes,
      candidate =>
        planClearOrganizationClaims(candidate, rows, {
          kiloUserId: 'user-2',
          organizationIds: new Set(['org-a', 'org-b']),
        }),
      { ...SEQ_SCAN_NO_INDEX, total: rows.length }
    );
    expect(best).toEqual({ name: INDEX_NAME, work: parentAndChild });
    expect(best.work.total).toBeLessThan(rows.length / 10);
  });
});
