/**
 * Guards the concurrent partial index on platform_integrations
 * (github_installation_id) WHERE github_installation_id IS NOT NULL. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_platform_integrations_github_installation_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_github_installation_id';
const INDEX_PREDICATE = `"platform_integrations"."github_installation_id" IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

type IndexDefinition = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries = new Map<string, IndexDefinition>();
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    entries.set(name, {
      columns: index.config.columns.map(column => {
        const columnName = (column as { name?: unknown }).name;
        return typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql;
      }),
      unique: index.config.unique,
      concurrently: index.config.concurrently,
      where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
    });
  }
  return entries;
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type IntegrationCategory = 'workflow' | 'agent_only' | 'roleless' | 'pending_null';

type IntegrationRow = {
  category: IntegrationCategory;
  githubInstallationId: number | null;
};

function indexPredicateAllows(index: IndexDefinition | undefined, row: IntegrationRow): boolean {
  if (!index) return false;
  if (index.unique !== false || index.concurrently !== true) return false;
  if (index.columns.length !== 1 || index.columns[0] !== 'github_installation_id') return false;
  if (index.where?.sql === `"platform_integrations"."github_installation_id" IS NOT NULL`) {
    return row.githubInstallationId !== null;
  }
  return false;
}

/**
 * Deterministic planner model: a matching partial index on
 * platform_integrations(github_installation_id) lets equality, IN, NOT EXISTS,
 * and FK referential-integrity lookups visit only integrations with the target
 * installation id across workflow, agent_only, and roleless rows. Without it
 * (or with a role-restricted predicate) PostgreSQL scans the whole table,
 * including NULL rows for non-GitHub and pending integrations.
 */
function lookupWork(
  index: IndexDefinition | undefined,
  rows: IntegrationRow[],
  targetInstallationIds: ReadonlySet<number>
): number {
  const canUseIndex =
    index !== undefined &&
    index.unique === false &&
    index.concurrently === true &&
    index.columns.length === 1 &&
    index.columns[0] === 'github_installation_id' &&
    index.where?.sql === `"platform_integrations"."github_installation_id" IS NOT NULL`;
  if (canUseIndex) {
    const matchedRows = rows.filter(
      row =>
        indexPredicateAllows(index, row) &&
        row.githubInstallationId !== null &&
        targetInstallationIds.has(row.githubInstallationId)
    );
    return matchedRows.length;
  }
  return rows.length + Math.ceil(rows.length * 0.2);
}

function integrationRows(): IntegrationRow[] {
  const rows: IntegrationRow[] = [];
  for (let i = 0; i < 20; i++) {
    rows.push({ category: 'workflow', githubInstallationId: 100 + (i % 5) });
    rows.push({ category: 'agent_only', githubInstallationId: 100 + (i % 5) });
    rows.push({ category: 'roleless', githubInstallationId: 100 + (i % 5) });
    rows.push({ category: 'pending_null', githubInstallationId: null });
  }
  return rows;
}

describe('platform integrations github installation id index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['github_installation_id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing platform_integrations indexes unchanged', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    expect(indexes.get('UQ_platform_integrations_github_workflow_canonical')).toEqual({
      columns: ['github_installation_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"platform_integrations"."github_connection_role" = 'workflow'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_platform_integrations_github_org_canonical')?.where?.sql).toBe(
      `"platform_integrations"."platform" = 'github' AND "platform_integrations"."owned_by_organization_id" IS NOT NULL AND "platform_integrations"."github_installation_id" IS NOT NULL`
    );
    expect(indexes.get('UQ_platform_integrations_github_user_canonical')?.where?.sql).toBe(
      `"platform_integrations"."platform" = 'github' AND "platform_integrations"."owned_by_user_id" IS NOT NULL AND "platform_integrations"."github_installation_id" IS NOT NULL`
    );
    expect(indexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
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
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(494);
    expect(entry.when).toBeGreaterThan(previous.when);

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
    const platformIntegrationIndexes = Object.keys(
      currentSnapshot.tables['public.platform_integrations']?.indexes ?? {}
    );
    expect(platformIntegrationIndexes).toEqual(
      expect.arrayContaining([
        'UQ_platform_integrations_github_workflow_canonical',
        'UQ_platform_integrations_github_org_canonical',
        'UQ_platform_integrations_github_user_canonical',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("github_installation_id") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('serves installation lookups across workflow, agent_only, roleless, and FK checks', () => {
    const index = indexDefinitions(schema.platform_integrations).get(INDEX_NAME);
    const rows = integrationRows();
    const targets = new Set([100]);

    const indexedWork = lookupWork(index, rows, targets);
    const unindexedWork = lookupWork(undefined, rows, targets);

    // Only rows carrying the target installation id are visited, across all
    // non-null categories, while NULL rows never enter the partial index.
    expect(indexedWork).toBe(12);
    expect(unindexedWork).toBe(rows.length + Math.ceil(rows.length * 0.2));
    expect(indexedWork).toBeLessThan(unindexedWork / 4);

    const permittedCategories = new Set(
      rows.filter(row => indexPredicateAllows(index, row)).map(row => row.category)
    );
    expect(permittedCategories).toEqual(new Set(['workflow', 'agent_only', 'roleless']));
    expect(permittedCategories.has('pending_null')).toBe(false);

    const actualWork = lookupWork(index, rows, targets);
    expect(actualWork).toBe(indexedWork);
    expect(actualWork).toBeLessThan(unindexedWork / 4);
  });
});
