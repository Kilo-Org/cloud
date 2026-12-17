/**
 * Guards the concurrent covering index for analytics joins that look up
 * `kilocode_users` rows by `user_numeric_id` and only project `id`:
 * `IDX_kilocode_users_user_numeric_id_id` on `kilocode_users (user_numeric_id, id)`.
 * The existing `UQ_kilocode_users_user_numeric_id` unique index and the
 * `custom_llm_data_consents` foreign key that depends on it must stay intact.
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

const MIGRATION_TAG = '0496_kilocode_users_user_numeric_id_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_user_numeric_id_id';
const UNIQUE_INDEX_NAME = 'UQ_kilocode_users_user_numeric_id';

type IndexColumn = { name: string };
type ColumnIndexConfig = { order?: string; nulls?: string };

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

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

type UserRow = {
  id: string;
  user_numeric_id: number;
};

/**
 * Counts the work a planner does for an analytics join that looks up
 * `kilocode_users` by `user_numeric_id` and projects only `id`. Only an index
 * leading with `user_numeric_id` can serve the lookup; when that index also
 * contains `id`, PostgreSQL answers it with an Index-Only Scan and zero heap
 * fetches.
 */
function planUserLabelLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: UserRow[],
  userNumericId: number
) {
  if (index.columns[0]?.name !== 'user_numeric_id' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.user_numeric_id === userNumericId);
  const covering = index.columns.slice(1).some(column => column.name === 'id');
  const heapFetches = covering ? 0 : matching.length;
  return {
    indexProbes: matching.length,
    heapFetches,
    total: matching.length + heapFetches,
  };
}

describe('kilocode_users user_numeric_id covering index', () => {
  it('declares the concurrent covering index on (user_numeric_id, id)', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'user_numeric_id', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the unique index, columns, and dependent foreign key unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(UNIQUE_INDEX_NAME)).toEqual({
      columns: [{ name: 'user_numeric_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: null,
    });

    const tableConfig = getTableConfig(schema.kilocode_users);
    expect(tableConfig.columns.map(column => column.name)).toContain('user_numeric_id');
    expect(tableConfig.columns.map(column => column.name)).toContain('id');

    const consentForeignKeys = getTableConfig(schema.custom_llm_data_consents).foreignKeys;
    const userForeignKey = consentForeignKeys.find(
      foreignKey => foreignKey.reference().foreignTable === schema.kilocode_users
    );
    expect(userForeignKey).toBeDefined();
    if (!userForeignKey) throw new Error('missing custom_llm_data_consents foreign key');
    const userReference = userForeignKey.reference();
    expect(userReference.columns.map(column => column.name)).toEqual(['user_numeric_id']);
    expect(userReference.foreignColumns.map(column => column.name)).toEqual(['user_numeric_id']);
    expect(userForeignKey.onDelete).toBe('cascade');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(496);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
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
        {
          indexes: Record<string, unknown>;
          foreignKeys: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'user_numeric_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.kilocode_users']?.indexes[UNIQUE_INDEX_NAME]).toEqual({
      name: UNIQUE_INDEX_NAME,
      columns: [{ expression: 'user_numeric_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: true,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables['public.custom_llm_data_consents']?.foreignKeys[
        'custom_llm_data_consents_user_numeric_id_kilocode_users_user_numeric_id_fk'
      ]
    ).toEqual({
      name: 'custom_llm_data_consents_user_numeric_id_kilocode_users_user_numeric_id_fk',
      tableFrom: 'custom_llm_data_consents',
      tableTo: 'kilocode_users',
      columnsFrom: ['user_numeric_id'],
      columnsTo: ['user_numeric_id'],
      onDelete: 'cascade',
      onUpdate: 'no action',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("user_numeric_id","id");`,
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
    expect(sql).not.toContain(UNIQUE_INDEX_NAME);
  });

  it('aligns with analytics user lookups that join on user_numeric_id and project id', () => {
    const adoption = readWebSource('organizations/ai-adoption-interactions.ts');
    expect(adoption).toContain(
      'JOIN ${kilocode_users} AS usage_user ON ${usageUser.user_numeric_id} = u.user_numeric_id'
    );
    expect(adoption).toContain('SELECT ${usageUser.id}');

    const usageAnalytics = readWebSource('usage-analytics/query.ts');
    expect(usageAnalytics).toContain("table: 'kilocode_users'");
    expect(usageAnalytics).toContain("tableId: 'user_numeric_id'");
    expect(usageAnalytics).toContain("tableValue: 'id'");
  });

  it('reduces user label lookup work from heap fetches to zero via an Index-Only Scan', () => {
    const rows: UserRow[] = [];
    for (let user = 0; user < 20; user++) {
      rows.push({ id: `user-${user}`, user_numeric_id: user + 1 });
    }
    // Each user has 50 usage rows in a realistic analytics join.
    const lookups = 50;

    const indexes = indexDefinitions(schema.kilocode_users);
    const unique = indexes.get(UNIQUE_INDEX_NAME);
    const covering = indexes.get(INDEX_NAME);
    if (!unique || !covering) throw new Error('missing kilocode_users index');

    for (let lookup = 0; lookup < lookups; lookup++) {
      expect(planUserLabelLookup(unique, rows, 4)).toEqual({
        indexProbes: 1,
        heapFetches: 1,
        total: 2,
      });
      expect(planUserLabelLookup(covering, rows, 4)).toEqual({
        indexProbes: 1,
        heapFetches: 0,
        total: 1,
      });
    }

    const uniqueWork = planUserLabelLookup(unique, rows, 4);
    const coveringWork = planUserLabelLookup(covering, rows, 4);
    expect(coveringWork.heapFetches).toBe(0);
    expect(coveringWork.heapFetches).toBeLessThan(uniqueWork.heapFetches);
    expect(coveringWork.total).toBeLessThan(uniqueWork.total);

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'user_numeric_id' && index.where === null
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([UNIQUE_INDEX_NAME, INDEX_NAME]);
    const bestWork = Math.min(
      ...[...indexes.values()].map(index => planUserLabelLookup(index, rows, 4).total)
    );
    expect(bestWork).toBe(1);
  });
});
