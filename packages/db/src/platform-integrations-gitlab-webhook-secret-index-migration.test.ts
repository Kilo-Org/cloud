/**
 * Guards the concurrent partial expression index added to
 * `platform_integrations` for unscoped GitLab webhook token lookups:
 * `IDX_platform_integrations_gitlab_webhook_secret` on
 * `(("metadata"->>'webhook_secret'), id)` filtered to GitLab rows that store a
 * webhook secret. Like `migration-journal.test.ts` this reads the generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0501_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';
const INDEX_PREDICATE =
  `"platform_integrations"."platform" = 'gitlab' AND ` +
  `"platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`;
const EXISTING_INDEX_NAMES = [
  'IDX_platform_integrations_integration_status',
  'IDX_platform_integrations_kilo_requester',
  'IDX_platform_integrations_owned_by_org_id',
  'IDX_platform_integrations_owned_by_org_platform',
  'IDX_platform_integrations_owned_by_user_id',
  'IDX_platform_integrations_owned_by_user_platform',
  'IDX_platform_integrations_platform',
  'IDX_platform_integrations_platform_inst_id',
  'IDX_platform_integrations_platform_requester',
  'UQ_platform_integrations_github_org_canonical',
  'UQ_platform_integrations_github_org_pending_target',
  'UQ_platform_integrations_github_user_canonical',
  'UQ_platform_integrations_github_user_pending_target',
  'UQ_platform_integrations_github_workflow_canonical',
  'UQ_platform_integrations_github_workflow_identity',
  'UQ_platform_integrations_linear_platform_inst',
  'UQ_platform_integrations_org_bitbucket',
  'UQ_platform_integrations_owned_by_org_platform_inst',
  'UQ_platform_integrations_owned_by_user_platform_inst',
  'UQ_platform_integrations_slack_platform_inst',
  'UQ_platform_integrations_user_bitbucket',
];

type WhereQuery = { sql: string; params: unknown[] };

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

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

/**
 * Deterministic model of an unscoped GitLab webhook token lookup. The partial
 * expression index serves both the token equality match and `ORDER BY id
 * LIMIT 1` in key order, so it visits only the matched rows. Without it,
 * PostgreSQL scans every GitLab row, extracts `metadata->>'webhook_secret'`
 * from each heap row, and sorts all token matches by `id`.
 */
function gitlabWebhookLookupWork(
  indexed: boolean,
  gitlabRows: number,
  gitlabRowsWithSecret: number,
  matchingRows: number,
  limit: number
): number {
  const matchedVisited = Math.min(matchingRows, limit);
  if (indexed && gitlabRowsWithSecret > 0) return matchedVisited;
  const heapExtractions = gitlabRows * 2;
  const sortWork = matchingRows * 2;
  return gitlabRows + heapExtractions + sortWork + matchedVisited;
}

describe('platform_integrations GitLab webhook secret index', () => {
  it('declares the partial expression index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    const webhookSecret = indexes.get(INDEX_NAME);
    expect(webhookSecret?.columns).toEqual([
      `("platform_integrations"."metadata"->>'webhook_secret')`,
      'id',
    ]);
    expect(webhookSecret?.unique).toBe(false);
    expect(webhookSecret?.concurrently).toBe(true);
    expect(webhookSecret?.where).toEqual({
      sql: INDEX_PREDICATE,
      params: [],
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect([...indexes.keys()].sort()).toEqual([...EXISTING_INDEX_NAMES, INDEX_NAME].sort());

    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_platform_integrations_github_workflow_identity')).toEqual({
      columns: [
        `COALESCE("platform_integrations"."github_app_type", 'standard')`,
        'platform_installation_id',
      ],
      unique: true,
      concurrently: true,
      where: {
        sql: `"platform_integrations"."github_connection_role" = 'workflow'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_platform_integrations_github_org_canonical')).toEqual({
      columns: ['owned_by_organization_id', 'github_installation_id'],
      unique: true,
      concurrently: true,
      where: {
        sql:
          `"platform_integrations"."platform" = 'github' AND ` +
          `"platform_integrations"."owned_by_organization_id" IS NOT NULL AND ` +
          `"platform_integrations"."github_installation_id" IS NOT NULL`,
        params: [],
      },
    });

    const checks = getTableConfig(schema.platform_integrations).checks.map(check => check.name);
    expect(checks).toEqual(
      expect.arrayContaining([
        'platform_integrations_github_connection_role_check',
        'platform_integrations_owner_check',
      ])
    );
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
    expect(entry.idx).toBe(501);
    expect(entry.when).toBeGreaterThan(1797510000000);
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
      tables: {
        'public.platform_integrations'?: { indexes: Record<string, unknown> };
      };
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const platformIntegrationSnapshot = currentSnapshot.tables['public.platform_integrations'];
    expect(platformIntegrationSnapshot?.indexes[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      isUnique: false,
      concurrently: true,
      where: INDEX_PREDICATE,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the production GitLab webhook lookup and bounds lookup work', () => {
    const source = readWebSource('integrations/db/platform-integrations.ts');
    const functionStart = source.indexOf(
      'export async function findGitLabIntegrationByWebhookToken('
    );
    expect(functionStart).toBeGreaterThan(-1);
    const functionEnd = source.indexOf('\nexport ', functionStart + 1);
    const lookupSource = source.slice(functionStart, functionEnd === -1 ? undefined : functionEnd);

    expect(lookupSource).toContain('eq(platform_integrations.platform, PLATFORM.GITLAB)');
    expect(lookupSource).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(lookupSource).toContain('.orderBy(platform_integrations.id)');
    expect(lookupSource).toContain('.limit(1)');
    expect(lookupSource).not.toContain('eq(platform_integrations.integration_status');
    expect(lookupSource).not.toContain('isNull(platform_integrations.suspended_at');

    const webhookSecret = indexDefinitions(schema.platform_integrations).get(INDEX_NAME);
    const indexed =
      webhookSecret?.concurrently === true &&
      webhookSecret.columns.length === 2 &&
      webhookSecret.columns[0] === `("platform_integrations"."metadata"->>'webhook_secret')` &&
      webhookSecret.columns[1] === 'id' &&
      webhookSecret.where?.sql === INDEX_PREDICATE;

    const gitlabRows = 500;
    const gitlabRowsWithSecret = 400;
    const matchingRows = 3;
    const limit = 1;

    const unindexedWork = gitlabWebhookLookupWork(
      false,
      gitlabRows,
      gitlabRowsWithSecret,
      matchingRows,
      limit
    );
    const indexedWork = gitlabWebhookLookupWork(
      true,
      gitlabRows,
      gitlabRowsWithSecret,
      matchingRows,
      limit
    );
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(1);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = gitlabWebhookLookupWork(
      indexed,
      gitlabRows,
      gitlabRowsWithSecret,
      matchingRows,
      limit
    );
    expect(actualWork).toBe(1);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
