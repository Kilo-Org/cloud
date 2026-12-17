/**
 * Guards the concurrent unconditional index for
 * `platform_integrations.github_installation_id` lookups:
 * `IDX_platform_integrations_github_installation_id` on
 * `platform_integrations (github_installation_id)`.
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

const MIGRATION_TAG = '0491_platform_integrations_github_installation_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_github_installation_id';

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

type IntegrationRow = {
  id: string;
  github_installation_id: string | null;
  github_connection_role: 'workflow' | 'agent_only' | null;
};

/**
 * Counts the work a planner does for an unfiltered
 * `WHERE github_installation_id = $1`. Only an index whose leading column is
 * `github_installation_id` and which has no partial predicate can serve the
 * query; otherwise PostgreSQL scans the whole table.
 */
function planUnfilteredInstallationLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: IntegrationRow[],
  installationId: string
) {
  if (index.columns[0]?.name !== 'github_installation_id' || index.where !== null) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(row => row.github_installation_id === installationId);
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('platform integrations github_installation_id index', () => {
  it('declares the concurrent unconditional index on github_installation_id', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'github_installation_id', order: 'asc', nulls: 'last' }],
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
    expect(currentSnapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'github_installation_id', isExpression: false, asc: true, nulls: 'last' },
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("github_installation_id");`,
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

  it('serves unfiltered github_installation_id lookups via the unconditional index, not a sequential scan', () => {
    const rows: IntegrationRow[] = [];
    for (let installation = 0; installation < 10; installation++) {
      for (let integration = 0; integration < 500; integration++) {
        rows.push({
          id: `${installation}-${integration}`,
          github_installation_id: `installation-${installation}`,
          // Only the last row per installation is a workflow connection, so the
          // partial workflow index matches at most one row per installation.
          github_connection_role: integration === 499 ? 'workflow' : 'agent_only',
        });
      }
    }

    const indexes = indexDefinitions(schema.platform_integrations);
    const unconditional = indexes.get(INDEX_NAME);
    const partial = indexes.get('UQ_platform_integrations_github_workflow_canonical');
    if (!unconditional || !partial) throw new Error('missing platform integrations index');

    expect(rows).toHaveLength(5000);
    expect(planUnfilteredInstallationLookup(unconditional, rows, 'installation-3')).toEqual({
      indexProbes: 500,
      heapFetches: 500,
      total: 500,
    });
    expect(planUnfilteredInstallationLookup(partial, rows, 'installation-3')).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'github_installation_id' && index.where === null
    );
    const best = Math.min(
      ...[...indexes.values()].map(
        index => planUnfilteredInstallationLookup(index, rows, 'installation-3').total
      )
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 5);
  });
});
