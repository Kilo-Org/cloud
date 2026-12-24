/**
 * Guards the concurrent partial owner-leading indexes on
 * `cloud_agent_environment_setup_runs` that back the polled
 * `listOpenSetupRunsForOwner` query:
 *
 * - `IDX_env_setup_runs_open_user_created` for personal owners.
 * - `IDX_env_setup_runs_open_org_created` for organization owners.
 *
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0563_env_setup_runs_open_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_INDEX = 'IDX_env_setup_runs_open_user_created';
const ORG_INDEX = 'IDX_env_setup_runs_open_org_created';
const OPEN_STATUSES = schema.OPEN_SETUP_RUN_STATUSES;
const OPEN_STATUS_PREDICATE = `"cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed')`;

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(): Map<string, IndexDefinition> {
  const config = getTableConfig(schema.cloud_agent_environment_setup_runs);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const name = index.config.name;
      if (!name) throw new Error('index is missing a name');
      const where = index.config.where;
      return [
        name,
        {
          columns: index.config.columns.map(column => {
            const columnName = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name:
                typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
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

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

type OwnerRunRow = {
  id: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
  status: (typeof schema.ENVIRONMENT_SETUP_RUN_STATUSES)[number];
  created_at: number;
};

function planOpenOwnerLookups(
  index: IndexDefinition,
  ownerColumn: 'owned_by_user_id' | 'owned_by_organization_id',
  ownerId: string,
  rows: OwnerRunRow[]
): { scannedRows: number; ids: string[] } {
  const serves =
    index.columns[0]?.name === ownerColumn &&
    index.columns[1]?.name === 'created_at' &&
    index.where === OPEN_STATUS_PREDICATE;
  const eligible = rows
    .filter(row => row[ownerColumn] === ownerId && OPEN_STATUSES.includes(row.status))
    .sort((left, right) => right.created_at - left.created_at);
  return {
    scannedRows: serves ? eligible.length : rows.length,
    ids: eligible.map(row => row.id),
  };
}

describe('env setup runs open owner lookup indexes', () => {
  it('declares concurrent partial owner-leading indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(USER_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_user_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: OPEN_STATUS_PREDICATE,
    });
    expect(indexes.get(ORG_INDEX)).toEqual({
      columns: [
        { name: 'owned_by_organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: OPEN_STATUS_PREDICATE,
    });
  });

  it('keeps the existing base indexes and open-target uniqueness constraint', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('IDX_env_setup_runs_user_id')).toEqual({
      columns: [{ name: 'owned_by_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_env_setup_runs_org_id')).toEqual({
      columns: [{ name: 'owned_by_organization_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_env_setup_runs_target')).toEqual({
      columns: [{ name: 'target_environment_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_env_setup_runs_published')).toEqual({
      columns: [{ name: 'published_environment_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_env_setup_runs_session')?.unique).toBe(true);
    expect(indexes.get('UQ_env_setup_runs_draft')?.unique).toBe(true);
    expect(indexes.get('UQ_env_setup_runs_open_target')?.unique).toBe(true);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(563);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0562_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0563_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.cloud_agent_environment_setup_runs']?.indexes;
    for (const [name, ownerColumn] of [
      [USER_INDEX, 'owned_by_user_id'],
      [ORG_INDEX, 'owned_by_organization_id'],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: [
          { expression: ownerColumn, isExpression: false, asc: true, nulls: 'last' },
          { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        ],
        isUnique: false,
        where: `"cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed')`,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("owned_by_user_id","created_at") WHERE ${OPEN_STATUS_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("owned_by_organization_id","created_at") WHERE ${OPEN_STATUS_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('serves open owner lookups from the partial indexes instead of scanning history', () => {
    const rows: OwnerRunRow[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: `history-${i.toString().padStart(4, '0')}`,
        owned_by_user_id: 'target-user',
        owned_by_organization_id: null,
        status: i % 2 === 0 ? 'published' : 'cancelled',
        created_at: i,
      });
    }
    rows.push(
      {
        id: 'open-older',
        owned_by_user_id: 'target-user',
        owned_by_organization_id: null,
        status: 'failed',
        created_at: 10,
      },
      {
        id: 'open-newer',
        owned_by_user_id: 'target-user',
        owned_by_organization_id: null,
        status: 'running',
        created_at: 20,
      },
      {
        id: 'other-owner-open',
        owned_by_user_id: 'other-user',
        owned_by_organization_id: null,
        status: 'running',
        created_at: 30,
      }
    );

    const indexes = indexDefinitions();
    const userIndex = indexes.get(USER_INDEX);
    if (!userIndex) throw new Error('missing user index');
    const userPlan = planOpenOwnerLookups(userIndex, 'owned_by_user_id', 'target-user', rows);
    expect(userPlan).toEqual({
      scannedRows: 2,
      ids: ['open-newer', 'open-older'],
    });

    const orgRows: OwnerRunRow[] = rows.map(row => ({
      ...row,
      owned_by_user_id: null,
      owned_by_organization_id: row.owned_by_user_id,
    }));
    const orgIndex = indexes.get(ORG_INDEX);
    if (!orgIndex) throw new Error('missing org index');
    const orgPlan = planOpenOwnerLookups(
      orgIndex,
      'owned_by_organization_id',
      'target-user',
      orgRows
    );
    expect(orgPlan).toEqual({
      scannedRows: 2,
      ids: ['open-newer', 'open-older'],
    });
  });
});
