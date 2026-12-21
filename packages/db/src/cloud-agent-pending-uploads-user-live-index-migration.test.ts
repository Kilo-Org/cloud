/**
 * Guards the concurrent partial index for account-wide live upload counts:
 * `IDX_cloud_agent_pending_uploads_user_live` on
 * `cloud_agent_pending_uploads (kilo_user_id) WHERE "cloud_agent_pending_uploads"."status" IN ('pending', 'released')`.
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

const MIGRATION_TAG = '0545_cloud_agent_pending_uploads_user_live_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cloud_agent_pending_uploads_user_live';
const LEGACY_INDEX_NAME = 'IDX_cloud_agent_pending_uploads_user_pending';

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

type PendingUploadRow = {
  kilo_user_id: string;
  status: 'pending' | 'linked' | 'released' | 'reaped';
};

/**
 * Deterministic structural work model for an account-wide live upload count
 * (`kilo_user_id = $1 AND status IN ('pending', 'released')`). With the partial
 * index, only the user's live rows are probed; without it, the composite user
 * index scans every historical row retained for that user and heap-filters.
 */
function liveCountWork(
  indexes: Map<string, DeclaredIndex>,
  rows: PendingUploadRow[],
  kiloUserId: string
): number {
  const partialIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where?.sql === `"cloud_agent_pending_uploads"."status" IN ('pending', 'released')` &&
      index.columns.length === 1 &&
      index.columns[0]?.name === 'kilo_user_id'
  );
  const userRows = rows.filter(row => row.kilo_user_id === kiloUserId);
  const liveRows = userRows.filter(row => row.status === 'pending' || row.status === 'released');

  return partialIndex ? liveRows.length + 1 : userRows.length + 1;
}

describe('cloud_agent_pending_uploads user live index', () => {
  it('declares the concurrent partial index on live uploads per user', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'kilo_user_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_pending_uploads"."status" IN ('pending', 'released')`,
        params: [],
      },
    });
  });

  it('keeps the other cloud_agent_pending_uploads indexes and constraints unchanged', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);
    expect([...indexes.keys()]).toEqual([
      'IDX_cloud_agent_pending_uploads_user_message_status',
      'IDX_cloud_agent_pending_uploads_expired',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_cloud_agent_pending_uploads_user_message_status')).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'message_uuid', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.cloud_agent_pending_uploads);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'kilo_user_id',
      'object_key',
      'message_uuid',
      'attachment_id',
      'byte_size',
      'status',
      'created_at',
      'expires_at',
    ]);
    expect(tableConfig.uniqueConstraints.map(key => key.getName())).toEqual([]);
    expect(tableConfig.columns.find(column => column.name === 'object_key')?.isUnique).toBe(true);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
      'cloud_agent_pending_uploads_status_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(545);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0544_operation_ledgers_hosted_delete_due_index');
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
    expect(
      currentSnapshot.tables['public.cloud_agent_pending_uploads']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: `"cloud_agent_pending_uploads"."status" IN ('pending', 'released')`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${LEGACY_INDEX_NAME}";`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_pending_uploads" USING btree ("kilo_user_id") WHERE "cloud_agent_pending_uploads"."status" IN ('pending', 'released');`,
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

  it('matches the production account-wide live upload count query', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/r2/cloud-agent-pending-uploads.ts'),
      'utf-8'
    );
    expect(source).toContain('eq(cloud_agent_pending_uploads.kilo_user_id, kiloUserId)');
    expect(source).toContain(
      "inArray(cloud_agent_pending_uploads.status, ['pending', 'released'])"
    );
    expect(source).toContain("eq(cloud_agent_pending_uploads.status, 'pending')");
    expect(source).toContain('pg_advisory_xact_lock');
    expect(source).toContain('accountCountCondition');
    expect(source).toContain('messageCountCondition');
  });

  it('reduces structural live-count work by excluding historical upload rows', () => {
    const rows: PendingUploadRow[] = [];
    for (let upload = 0; upload < 10000; upload++) {
      rows.push({
        kilo_user_id: 'user-a',
        status: upload % 2 === 0 ? 'linked' : 'reaped',
      });
    }
    for (let upload = 0; upload < 5; upload++) {
      rows.push({ kilo_user_id: 'user-a', status: 'pending' });
    }
    for (let upload = 0; upload < 2; upload++) {
      rows.push({ kilo_user_id: 'user-a', status: 'released' });
    }
    rows.push({ kilo_user_id: 'user-b', status: 'pending' });

    const indexes = indexDefinitions(schema.cloud_agent_pending_uploads);
    const indexed = liveCountWork(indexes, rows, 'user-a');
    const unindexed = liveCountWork(new Map(), rows, 'user-a');

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    expect(indexed).toBe(8);
    expect(unindexed).toBe(rows.length - 1 + 1);
    expect(indexed).toBeLessThan(unindexed / 1000);
  });
});
