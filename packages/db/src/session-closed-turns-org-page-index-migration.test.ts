/**
 * Guards the concurrent composite index for organization-scoped closed-turn
 * exports on `session_closed_turns`:
 * `IDX_session_closed_turns_org_page` on
 * `(organization_id, session_id, kilo_user_id, turn_message_id)`.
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

const MIGRATION_TAG = '0549_session_closed_turns_org_page_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_session_closed_turns_org_page';
const EXPECTED_COLUMNS = ['organization_id', 'session_id', 'kilo_user_id', 'turn_message_id'];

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

type TurnRow = {
  organization_id: string | null;
  session_id: string;
  kilo_user_id: string;
  turn_message_id: string;
};

/**
 * Deterministic structural work model for the organization-scoped keyset page:
 * filter by `organization_id` and take `limit` rows ordered by
 * `(session_id, kilo_user_id, turn_message_id)`. With the composite index the
 * planner seeks the org prefix and stops after the page; without it every row
 * of the organization is scanned and sorted.
 */
function orgPageWork(
  indexes: Map<string, DeclaredIndex>,
  rows: TurnRow[],
  organizationId: string,
  limit: number
): { scanWork: number; sortWork: number; total: number } {
  const supportingIndex = [...indexes.values()].find(
    index =>
      index.concurrently === true &&
      index.where === null &&
      index.columns.length === EXPECTED_COLUMNS.length &&
      EXPECTED_COLUMNS.every((column, position) => index.columns[position]?.name === column)
  );
  const orgRows = rows.filter(row => row.organization_id === organizationId);
  if (supportingIndex) {
    return {
      scanWork: Math.min(orgRows.length, limit),
      sortWork: 0,
      total: Math.min(orgRows.length, limit),
    };
  }
  const sortWork = orgRows.length * Math.ceil(Math.log2(Math.max(orgRows.length, 2)));
  return { scanWork: orgRows.length, sortWork, total: orgRows.length + sortWork };
}

describe('session_closed_turns organization page index', () => {
  it('declares the concurrent composite index in the organization page order', () => {
    const indexes = indexDefinitions(schema.session_closed_turns);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'session_id', order: 'asc', nulls: 'last' },
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'turn_message_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing closed-turn index, primary key, and foreign keys unchanged', () => {
    const indexes = indexDefinitions(schema.session_closed_turns);
    expect([...indexes.keys()]).toEqual([
      'IDX_session_closed_turns_org_closed_at',
      'IDX_session_closed_turns_org_page',
    ]);
    expect(indexes.get('IDX_session_closed_turns_org_closed_at')).toMatchObject({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'closed_at', order: 'asc', nulls: 'last' },
      ],
      unique: false,
    });

    const tableConfig = getTableConfig(schema.session_closed_turns);
    expect(tableConfig.primaryKeys.map(key => key.columns.map(column => column.name))).toEqual([
      ['kilo_user_id', 'session_id', 'turn_message_id'],
    ]);
    expect(tableConfig.foreignKeys.map(key => key.getName()).sort()).toEqual([
      'session_closed_turns_organization_id_organizations_id_fk',
      'session_closed_turns_session_fk',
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
    expect(entry.idx).toBe(549);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0548_organizations_live_enterprise_id');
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
    expect(currentSnapshot.tables['public.session_closed_turns']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: EXPECTED_COLUMNS.map(expression => ({
        expression,
        isExpression: false,
        asc: true,
        nulls: 'last',
      })),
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "session_closed_turns" USING btree ("organization_id","session_id","kilo_user_id","turn_message_id");`,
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

  it('reduces organization page work by avoiding a full scan and sort', () => {
    const rows: TurnRow[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        organization_id: index < 100 ? 'org-a' : 'org-b',
        session_id: `session-${(index % 100).toString().padStart(3, '0')}`,
        kilo_user_id: `user-${(index % 100).toString().padStart(3, '0')}`,
        turn_message_id: `msg-${index.toString().padStart(4, '0')}`,
      });
    }
    const indexes = indexDefinitions(schema.session_closed_turns);
    const indexed = orgPageWork(indexes, rows, 'org-a', 25);
    const unindexed = orgPageWork(new Map(), rows, 'org-a', 25);

    expect(indexed.scanWork).toBe(25);
    expect(indexed.sortWork).toBe(0);
    expect(indexed.total).toBe(25);
    expect(unindexed.scanWork).toBe(100);
    expect(unindexed.sortWork).toBeGreaterThan(0);
    expect(indexed.total).toBeLessThan(unindexed.total);
  });
});
