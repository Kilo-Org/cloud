/**
 * Guards the concurrent partial expression index on platform_integrations for
 * GitLab webhook secret lookups. Like `migration-journal.test.ts` this reads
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

const MIGRATION_TAG = '0493_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';
const INDEX_EXPRESSION = `("platform_integrations"."metadata"->>'webhook_secret')`;
const INDEX_PREDICATE = `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

type IntegrationRow = {
  id: number;
  platform: 'gitlab' | 'github' | 'bitbucket';
  secret: string | null;
};

type IndexedRow = IntegrationRow & { secret: string };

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

function makeRows(): IntegrationRow[] {
  const rows: IntegrationRow[] = [
    { id: 10, platform: 'gitlab', secret: 'hit-secret' },
    { id: 20, platform: 'github', secret: 'github-secret' },
  ];
  // Secret-less GitLab rows are excluded from the partial index.
  for (let i = 0; i < 30; i++) {
    rows.push({ id: 100 + i, platform: 'gitlab', secret: null });
  }
  // Ordinary GitLab rows that carry other secrets.
  for (let i = 0; i < 20; i++) {
    rows.push({ id: 300 + i, platform: 'gitlab', secret: `other-secret-${i}` });
  }
  // Non-GitLab integrations never enter the partial index.
  for (let i = 0; i < 10; i++) {
    rows.push({ id: 400 + i, platform: 'bitbucket', secret: `other-secret-${i}` });
  }
  // Duplicate secrets inserted out of id order; the index keys end by id so the
  // first matching key is the deterministic ORDER BY id LIMIT 1 winner.
  for (const id of [207, 203, 205, 201, 208, 202, 206, 204]) {
    rows.push({ id, platform: 'gitlab', secret: 'duplicate-secret' });
  }
  return rows;
}

function compareIndexEntries(a: IndexedRow, b: IndexedRow): number {
  if (a.secret !== b.secret) return a.secret < b.secret ? -1 : 1;
  return a.id - b.id;
}

function buildPartialIndex(rows: IntegrationRow[]): IndexedRow[] {
  return rows
    .filter((row): row is IndexedRow => row.platform === 'gitlab' && row.secret !== null)
    .sort(compareIndexEntries);
}

function lookupWork(
  rows: IntegrationRow[],
  entries: IndexedRow[],
  token: string,
  indexed: boolean
): { id: number | null; work: number } {
  if (indexed) {
    let work = 0;
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const entry = entries[mid];
      if (!entry) throw new Error('index entry missing');
      work += 1;
      if (entry.secret < token) low = mid + 1;
      else high = mid;
    }
    const candidate = entries[low];
    if (!candidate || candidate.secret !== token) return { id: null, work };
    // The first matching key already has the smallest id.
    return { id: candidate.id, work: work + 1 };
  }

  let work = 0;
  const matches: number[] = [];
  for (const row of rows) {
    if (row.platform !== 'gitlab') continue;
    // Heap tuple fetch plus JSONB ->> extraction for every GitLab row.
    work += 2;
    if (row.secret === token) matches.push(row.id);
  }
  matches.sort((a, b) => a - b);
  work += Math.max(0, matches.length - 1);
  return { id: matches[0] ?? null, work };
}

describe('platform_integrations GitLab webhook secret index', () => {
  it('declares the concurrent partial expression index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [INDEX_EXPRESSION, 'id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing platform_integrations indexes and checks unchanged', () => {
    const config = getTableConfig(schema.platform_integrations);
    expect(config.indexes.map(index => index.config.name)).toEqual([
      'UQ_platform_integrations_owned_by_org_platform_inst',
      'UQ_platform_integrations_owned_by_user_platform_inst',
      'UQ_platform_integrations_slack_platform_inst',
      'UQ_platform_integrations_linear_platform_inst',
      'UQ_platform_integrations_github_org_canonical',
      'UQ_platform_integrations_github_workflow_canonical',
      'UQ_platform_integrations_github_workflow_identity',
      'UQ_platform_integrations_github_user_canonical',
      'UQ_platform_integrations_github_org_pending_target',
      'UQ_platform_integrations_github_user_pending_target',
      'UQ_platform_integrations_user_bitbucket',
      'UQ_platform_integrations_org_bitbucket',
      'IDX_platform_integrations_owned_by_org_id',
      'IDX_platform_integrations_owned_by_user_id',
      'IDX_platform_integrations_platform_inst_id',
      'IDX_platform_integrations_platform',
      INDEX_NAME,
      'IDX_platform_integrations_owned_by_org_platform',
      'IDX_platform_integrations_owned_by_user_platform',
      'IDX_platform_integrations_integration_status',
      'IDX_platform_integrations_kilo_requester',
      'IDX_platform_integrations_platform_requester',
    ]);
    expect(config.checks.map(check => check.name)).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
    ]);

    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_platform_integrations_slack_platform_inst')).toEqual({
      columns: ['platform', 'platform_installation_id'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"platform_integrations"."platform" = 'slack' AND "platform_integrations"."platform_installation_id" IS NOT NULL`,
        params: [],
      },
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
    expect(entry.idx).toBe(493);
    for (const earlier of journal.entries.slice(0, -1)) {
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
          checkConstraints: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const platformIntegrations = currentSnapshot.tables['public.platform_integrations'];
    if (!platformIntegrations) throw new Error('missing platform_integrations snapshot');
    expect(platformIntegrations.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: `("metadata"->>'webhook_secret')`,
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INDEX_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(Object.keys(platformIntegrations.foreignKeys)).toEqual([
      'platform_integrations_owned_by_organization_id_organizations_id_fk',
      'platform_integrations_owned_by_user_id_kilocode_users_id_fk',
      'platform_integrations_github_installation_id_github_app_installations_id_fk',
    ]);
    expect(Object.keys(platformIntegrations.checkConstraints)).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
    ]);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the findGitLabIntegrationByWebhookToken query predicates', () => {
    const source = readRepoFile('apps/web/src/lib/integrations/db/platform-integrations.ts');
    const start = source.indexOf('export async function findGitLabIntegrationByWebhookToken');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf('\n}', start);
    expect(end).toBeGreaterThan(start);
    const functionSource = source.slice(start, end + 2);

    expect(functionSource).toContain('eq(platform_integrations.platform, PLATFORM.GITLAB)');
    expect(functionSource).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(functionSource).toContain('.orderBy(platform_integrations.id)');
    expect(functionSource).toContain('.limit(1)');

    const constants = readRepoFile('apps/web/src/lib/integrations/core/constants.ts');
    expect(constants).toMatch(/GITLAB:\s*'gitlab'/);
  });

  it('reduces structural lookup work across hits, misses, and tie-breaking', () => {
    const index = indexDefinitions(schema.platform_integrations).get(INDEX_NAME);
    const indexed =
      index !== undefined &&
      index.unique === false &&
      index.concurrently === true &&
      index.columns.length === 2 &&
      index.columns[0] === INDEX_EXPRESSION &&
      index.columns[1] === 'id' &&
      index.where?.sql === INDEX_PREDICATE;
    expect(indexed).toBe(true);

    const rows = makeRows();
    const entries = buildPartialIndex(rows);
    expect(entries.every(entry => entry.platform === 'gitlab' && entry.secret !== null)).toBe(true);
    expect(
      entries.filter(entry => entry.secret === 'duplicate-secret').map(entry => entry.id)
    ).toEqual([201, 202, 203, 204, 205, 206, 207, 208]);
    expect(entries.some(entry => entry.secret === 'github-secret')).toBe(false);
    expect(entries.some(entry => entry.secret === null)).toBe(false);

    const scenarios = [
      { name: 'hit', token: 'hit-secret', expectedId: 10 },
      { name: 'miss', token: 'missing-secret', expectedId: null },
      { name: 'non-GitLab rows', token: 'github-secret', expectedId: null },
      { name: 'secret-less GitLab rows', token: '', expectedId: null },
      { name: 'duplicate-secret tie-breaking', token: 'duplicate-secret', expectedId: 201 },
    ];

    let indexedTotal = 0;
    let unindexedTotal = 0;
    const maxIndexedWork = Math.ceil(Math.log2(entries.length + 1)) + 1;
    for (const scenario of scenarios) {
      const unindexed = lookupWork(rows, entries, scenario.token, false);
      const indexedResult = lookupWork(rows, entries, scenario.token, indexed);
      expect(unindexed.id).toBe(scenario.expectedId);
      expect(indexedResult.id).toBe(scenario.expectedId);
      expect(indexedResult.work).toBeGreaterThan(0);
      expect(indexedResult.work).toBeLessThanOrEqual(maxIndexedWork);
      expect(indexedResult.work).toBeLessThan(unindexed.work);
      indexedTotal += indexedResult.work;
      unindexedTotal += unindexed.work;
    }

    expect(indexedTotal).toBeLessThan(unindexedTotal / 5);
  });
});
