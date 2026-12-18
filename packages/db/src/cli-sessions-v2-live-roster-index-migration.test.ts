/**
 * Guards the concurrent partial index for the live-roster queries on
 * `cli_sessions_v2`: `IDX_cli_sessions_v2_live_roster` on
 * `(kilo_user_id, organization_id, live_roster_lease_expires_at)` with
 * `WHERE cli_sessions_v2.live_roster_claim_incarnation IS NOT NULL`.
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

const MIGRATION_TAG = '0507_cli_sessions_v2_live_roster_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cli_sessions_v2_live_roster';

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.flatMap(index => {
      const name = index.config.name;
      if (!name) return [];
      const where = index.config.where;
      return [
        [
          name,
          {
            columns: index.config.columns.map(column => {
              const columnName = (column as { name?: unknown }).name;
              const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
              return {
                name:
                  typeof columnName === 'string'
                    ? columnName
                    : dialect.sqlToQuery(column as SQL).sql,
                order: indexConfig?.order ?? 'asc',
                nulls: indexConfig?.nulls ?? 'last',
              };
            }),
            unique: index.config.unique,
            concurrently: index.config.concurrently,
            where: where ? dialect.sqlToQuery(where).sql : null,
          },
        ] as const,
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SessionRow = {
  kilo_user_id: string;
  organization_id: string | null;
  live_roster_claim_incarnation: string | null;
  live_roster_lease_expires_at: number | null;
  parent_organization_id: string | null;
};

const LIVE_ROSTER_PREDICATE = '"cli_sessions_v2"."live_roster_claim_incarnation" IS NOT NULL';

/**
 * Counts the work a planner does for a live-roster query. Only a partial index
 * with the live-claim predicate and leading `kilo_user_id` restricts the scan
 * to claimed rows; otherwise PostgreSQL scans the user's full session history
 * and heap-fetches every row.
 */
function planLiveRosterScan(
  index: IndexDefinition,
  rows: SessionRow[],
  query: {
    kiloUserId: string;
    organizationId: string | null;
    allChildOrganizations?: boolean;
    now: number;
  }
) {
  const columns = index.columns.map(column => column.name);
  const hasLivePredicate = index.where === LIVE_ROSTER_PREDICATE;
  if (columns[0] !== 'kilo_user_id' || !hasLivePredicate) {
    const heapFetches = rows.length;
    return { indexProbes: 0, heapFetches, total: heapFetches };
  }

  const userRows = rows.filter(
    row => row.kilo_user_id === query.kiloUserId && row.live_roster_claim_incarnation !== null
  );
  // The second key narrows by tenant when it is equality (single organization)
  // or IS NULL (personal); `allSessions` only uses the leading key.
  const scopedRows =
    query.allChildOrganizations === true || columns[1] !== 'organization_id'
      ? userRows
      : userRows.filter(row =>
          query.organizationId === null
            ? row.organization_id === null
            : row.organization_id === query.organizationId
        );
  const indexProbes = scopedRows.length;
  const matching = scopedRows.filter(row => {
    if (query.allChildOrganizations === true) {
      return (
        row.organization_id === query.organizationId ||
        row.parent_organization_id === query.organizationId
      );
    }
    return query.organizationId === null
      ? row.organization_id === null
      : row.organization_id === query.organizationId;
  });
  return { indexProbes, heapFetches: indexProbes, total: matching.length };
}

describe('cli sessions v2 live roster index', () => {
  it('declares the concurrent partial index on the live-roster lookup columns', () => {
    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'live_roster_lease_expires_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: LIVE_ROSTER_PREDICATE,
    });
  });

  it('keeps existing cli_sessions_v2 columns and indexes unchanged', () => {
    const tableConfig = getTableConfig(schema.cli_sessions_v2);
    expect(tableConfig.columns.map(column => column.name)).toEqual(
      expect.arrayContaining([
        'live_roster_fence',
        'live_roster_claim_incarnation',
        'live_roster_claim_fence',
        'live_roster_lease_expires_at',
      ])
    );

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    expect([...indexes.keys()]).toEqual(
      expect.arrayContaining([
        'IDX_cli_sessions_v2_profile_id',
        'IDX_cli_sessions_v2_organization_id',
        'IDX_cli_sessions_v2_user_updated',
        'IDX_cli_sessions_v2_user_activity',
        'IDX_cli_sessions_v2_workspace_active',
        'IDX_cli_sessions_v2_git_url_pr_number',
        INDEX_NAME,
      ])
    );
    expect(indexes.get('IDX_cli_sessions_v2_profile_id')).toEqual({
      columns: [{ name: 'profile_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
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
    expect(entry.idx).toBe(507);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0506_user_avatars_and_avatar_edited_at');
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_sessions_v2" USING btree ("kilo_user_id","organization_id","live_roster_lease_expires_at") WHERE "cli_sessions_v2"."live_roster_claim_incarnation" IS NOT NULL;`,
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

  it('serves readLiveRoster and claim invalidation from claimed rows, not full history', () => {
    const rows: SessionRow[] = [];
    for (let user = 0; user < 5; user++) {
      for (let session = 0; session < 1000; session++) {
        const claimed = session < 5;
        rows.push({
          kilo_user_id: `user-${user}`,
          organization_id: session % 3 === 0 ? 'org-a' : session % 3 === 1 ? 'org-b' : null,
          live_roster_claim_incarnation: claimed ? `conn-${session}` : null,
          live_roster_lease_expires_at: claimed ? 1000 + session : null,
          parent_organization_id: session % 3 === 1 ? 'org-a' : null,
        });
      }
    }

    const indexes = indexDefinitions(schema.cli_sessions_v2);
    const liveRoster = indexes.get(INDEX_NAME);
    if (!liveRoster) throw new Error('missing live roster index');
    const fullHistoryIndexes = [...indexes.values()].filter(
      index => index.where === null && index.columns[0]?.name === 'kilo_user_id'
    );
    expect(fullHistoryIndexes.length).toBeGreaterThan(0);

    const queries = [
      {
        name: 'readLiveRoster personal',
        query: { kiloUserId: 'user-2', organizationId: null, now: 1500 },
      },
      {
        name: 'readLiveRoster organization',
        query: { kiloUserId: 'user-2', organizationId: 'org-a', now: 1500 },
      },
      {
        name: 'clearLiveRosterOrganizationClaims single org',
        query: { kiloUserId: 'user-2', organizationId: 'org-a', now: 1500 },
      },
      {
        name: 'clearLiveRosterOrganizationClaims parent+child allSessions',
        query: {
          kiloUserId: 'user-2',
          organizationId: 'org-a',
          allChildOrganizations: true,
          now: 1500,
        },
      },
    ];

    for (const { query } of queries) {
      const plan = planLiveRosterScan(liveRoster, rows, query);
      const fullHistoryPlan = Math.min(
        ...fullHistoryIndexes.map(index => planLiveRosterScan(index, rows, query).total)
      );
      expect(plan.indexProbes).toBeLessThanOrEqual(5);
      expect(plan.total).toBeLessThanOrEqual(5);
      expect(fullHistoryPlan).toBe(rows.length);
      expect(plan.total).toBeLessThan(fullHistoryPlan / 10);
    }
  });
});
