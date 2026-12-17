/**
 * Guards the concurrent partial index for general `platform_integrations`
 * lookups by `github_installation_id`:
 * `IDX_platform_integrations_github_installation_id` on
 * `platform_integrations (github_installation_id) WHERE github_installation_id
 * IS NOT NULL`. The existing unique indexes, foreign key, and check constraints
 * on the table must stay intact. Like `migration-journal.test.ts` this reads
 * the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_platform_integrations_github_installation_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_github_installation_id';
const NULL_ONLY_WHERE = '"platform_integrations"."github_installation_id" IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};
type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const definitions: [string, IndexDefinition][] = [];
  for (const index of config.indexes) {
    const indexName = index.config.name;
    if (!indexName) continue;
    const where = index.config.where;
    definitions.push([
      indexName,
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
    ]);
  }
  return new Map(definitions);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type IntegrationRole = 'workflow' | 'agent_only' | null;
type IntegrationRow = {
  id: string;
  github_installation_id: string | null;
  platform: string;
  github_connection_role: IntegrationRole;
};

function normalizePredicate(where: string | null): string | null {
  return where === null ? null : where.replace(/\s+/g, ' ').trim();
}

/**
 * Only an index whose leading column is `github_installation_id` and whose
 * predicate at most excludes NULLs can serve equality, `IN (...)`, `NOT
 * EXISTS`, and foreign-key probes across every connection role. The existing
 * `UQ_platform_integrations_github_workflow_canonical` index is partial on
 * `github_connection_role = 'workflow'`, so it cannot answer these probes.
 */
function isGeneralInstallationIndex(index: IndexDefinition): boolean {
  if (index.columns[0]?.name !== 'github_installation_id') return false;
  const predicate = normalizePredicate(index.where);
  return predicate === null || predicate === NULL_ONLY_WHERE;
}

function indexEntries(index: IndexDefinition, rows: IntegrationRow[]): IntegrationRow[] {
  const predicate = normalizePredicate(index.where);
  if (predicate === null) return rows;
  if (predicate === NULL_ONLY_WHERE) {
    return rows.filter(row => row.github_installation_id !== null);
  }
  if (predicate === '"platform_integrations"."github_connection_role" = \'workflow\'') {
    return rows.filter(row => row.github_connection_role === 'workflow');
  }
  return [];
}

/**
 * Deterministic planner model for lookups by `github_installation_id`. A
 * usable index costs O(log N + K) per probe plus the matching rows; without
 * one, PostgreSQL falls back to reading the whole table.
 */
function planInstallationLookup(
  indexes: Map<string, IndexDefinition>,
  rows: IntegrationRow[],
  targetIds: string[]
) {
  const targets = new Set(targetIds);
  const matching = rows.filter(
    row => row.github_installation_id !== null && targets.has(row.github_installation_id)
  );
  const usable = [...indexes.values()].some(isGeneralInstallationIndex);
  if (!usable) {
    return { strategy: 'sequential scan', work: rows.length + targetIds.length, matching };
  }
  const probeCost = Math.ceil(Math.log2(rows.length + 1));
  return {
    strategy: 'index scan',
    work: targetIds.length * probeCost + matching.length,
    matching,
  };
}

describe('platform_integrations github_installation_id partial index', () => {
  it('declares the concurrent partial index on github_installation_id', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'github_installation_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: NULL_ONLY_WHERE,
    });
  });

  it('keeps existing columns, foreign keys, check constraints, and indexes unchanged', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get('UQ_platform_integrations_github_workflow_canonical')).toEqual({
      columns: [{ name: 'github_installation_id', order: 'asc', nulls: 'last' }],
      unique: true,
      concurrently: true,
      where: '"platform_integrations"."github_connection_role" = \'workflow\'',
    });
    for (const name of [
      'UQ_platform_integrations_github_org_canonical',
      'UQ_platform_integrations_github_user_canonical',
      'IDX_platform_integrations_platform_inst_id',
    ]) {
      expect(indexes.has(name)).toBe(true);
    }

    const tableConfig = getTableConfig(schema.platform_integrations);
    expect(tableConfig.columns.map(column => column.name)).toContain('github_installation_id');
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
    ]);

    const installationForeignKey = tableConfig.foreignKeys.find(
      foreignKey => foreignKey.reference().foreignTable === schema.github_app_installations
    );
    expect(installationForeignKey).toBeDefined();
    if (!installationForeignKey) throw new Error('missing github_app_installations foreign key');
    const reference = installationForeignKey.reference();
    expect(reference.columns.map(column => column.name)).toEqual(['github_installation_id']);
    expect(reference.foreignColumns.map(column => column.name)).toEqual(['id']);
    expect(installationForeignKey.onDelete).toBe('restrict');
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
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
      where: NULL_ONLY_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("github_installation_id") WHERE ${NULL_ONLY_WHERE};`,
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
    expect(sql).not.toContain('UQ_platform_integrations_github_workflow_canonical');
  });

  it('serves general lookups across all roles while excluding unbound rows from the index', () => {
    const rows: IntegrationRow[] = [];
    for (let i = 0; i < 200; i++) {
      rows.push({
        id: `workflow-${i}`,
        github_installation_id: `inst-${i}`,
        platform: 'github',
        github_connection_role: 'workflow',
      });
      rows.push({
        id: `agent-${i}`,
        github_installation_id: `inst-${i}`,
        platform: 'github',
        github_connection_role: 'agent_only',
      });
    }
    for (let i = 0; i < 100; i++) {
      rows.push({
        id: `null-role-${i}`,
        github_installation_id: `inst-${i}`,
        platform: 'github',
        github_connection_role: null,
      });
    }
    for (let i = 0; i < 150; i++) {
      rows.push({
        id: `unbound-${i}`,
        github_installation_id: null,
        platform: 'github',
        github_connection_role: i % 2 === 0 ? 'workflow' : 'agent_only',
      });
      rows.push({
        id: `slack-${i}`,
        github_installation_id: null,
        platform: 'slack',
        github_connection_role: null,
      });
    }

    const indexes = indexDefinitions(schema.platform_integrations);
    const index = indexes.get(INDEX_NAME);
    if (!index) throw new Error('missing platform_integrations index');

    const generalIndexes = [...indexes.entries()]
      .filter(([, candidate]) => isGeneralInstallationIndex(candidate))
      .map(([name]) => name);
    expect(generalIndexes).toEqual([INDEX_NAME]);

    const indexedRows = indexEntries(index, rows);
    expect(indexedRows).toHaveLength(500);
    expect(indexedRows.every(row => row.github_installation_id !== null)).toBe(true);
    expect(new Set(indexedRows.map(row => row.github_connection_role))).toEqual(
      new Set(['workflow', 'agent_only', null])
    );
    expect(indexedRows.some(row => row.platform !== 'github')).toBe(false);

    const equality = planInstallationLookup(indexes, rows, ['inst-10']);
    expect(equality.strategy).toBe('index scan');
    expect(equality.matching).toHaveLength(3);
    expect(equality.work).toBeLessThan(rows.length);

    const batch = planInstallationLookup(indexes, rows, ['inst-10', 'inst-50']);
    expect(batch.strategy).toBe('index scan');
    expect(batch.matching).toHaveLength(6);
    expect(batch.work).toBeLessThan(rows.length);

    // User anonymization checks `NOT EXISTS` per installation, including an
    // installation with no remaining associations.
    const antiJoin = ['inst-10', 'inst-999'].map(id => ({
      id,
      plan: planInstallationLookup(indexes, rows, [id]),
    }));
    expect(antiJoin.find(item => item.id === 'inst-10')?.plan.matching).toHaveLength(3);
    expect(antiJoin.find(item => item.id === 'inst-999')?.plan.matching).toHaveLength(0);
    expect(antiJoin.every(item => item.plan.strategy === 'index scan')).toBe(true);
    expect(antiJoin.reduce((total, item) => total + item.plan.work, 0)).toBeLessThan(rows.length);

    // `ON DELETE RESTRICT` on github_app_installations must find references in
    // every connection role before allowing a delete.
    const restrictCheck = planInstallationLookup(indexes, rows, ['inst-10']);
    expect(restrictCheck.strategy).toBe('index scan');
    expect(new Set(restrictCheck.matching.map(row => row.github_connection_role))).toEqual(
      new Set([null, 'agent_only', 'workflow'])
    );
    expect(restrictCheck.work).toBeLessThan(rows.length);

    const workflowOnly = indexes.get('UQ_platform_integrations_github_workflow_canonical');
    if (!workflowOnly) throw new Error('missing workflow canonical index');
    const workflowOnlyPlan = planInstallationLookup(
      new Map([['UQ_platform_integrations_github_workflow_canonical', workflowOnly]]),
      rows,
      ['inst-10']
    );
    expect(workflowOnlyPlan.strategy).toBe('sequential scan');
    expect(workflowOnlyPlan.work).toBeGreaterThanOrEqual(rows.length);
  });
});
