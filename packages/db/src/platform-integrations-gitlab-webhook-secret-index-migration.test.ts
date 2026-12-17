/**
 * Guards the concurrent partial expression index for unscoped GitLab webhook
 * deliveries:
 * `IDX_platform_integrations_gitlab_webhook_secret` on
 * `platform_integrations (("metadata"->>'webhook_secret'), id)` restricted to
 * GitLab integrations that store a webhook secret. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0496_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';
const SCHEMA_SECRET_EXPRESSION = `("platform_integrations"."metadata"->>'webhook_secret')`;
const SNAPSHOT_SECRET_EXPRESSION = `("metadata"->>'webhook_secret')`;
const PREDICATE = `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`;

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map<string, IndexDefinition>(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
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

type IntegrationRow = {
  id: string;
  platform: string;
  integration_status: string;
  metadata: Record<string, unknown> | null;
};

function webhookSecret(row: IntegrationRow): string | null {
  const secret = row.metadata?.webhook_secret;
  return typeof secret === 'string' ? secret : null;
}

/**
 * Models the work `findGitLabIntegrationByWebhookToken` does for a lookup.
 * The partial expression index probes only rows whose stored secret matches;
 * the platform-only index still reads every GitLab row and extracts JSONB from
 * each one; any other access path scans the whole table.
 */
function planGitLabWebhookSecretLookup(
  index: IndexDefinition,
  rows: IntegrationRow[],
  token: string
) {
  const matchesQuery = (row: IntegrationRow) =>
    row.platform === 'gitlab' && webhookSecret(row) === token;
  const servesQuery =
    index.columns[0]?.name === SCHEMA_SECRET_EXPRESSION &&
    index.columns[1]?.name === 'id' &&
    index.where === PREDICATE;
  let probedRows: number;
  if (servesQuery) {
    probedRows = rows.filter(matchesQuery).length;
  } else if (index.columns[0]?.name === 'platform') {
    probedRows = rows.filter(row => row.platform === 'gitlab').length;
  } else {
    probedRows = rows.length;
  }

  const matchingRows = rows.filter(matchesQuery).sort((a, b) => {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  return { probedRows, resultId: matchingRows[0]?.id ?? null };
}

describe('platform integrations GitLab webhook secret index', () => {
  it('declares the concurrent partial expression index on webhook secret and id', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    const index = indexes.get(INDEX_NAME);
    expect(index).toEqual({
      columns: [
        { name: SCHEMA_SECRET_EXPRESSION, order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: PREDICATE,
    });
    expect(index?.columns[0]?.name).toBe(`("platform_integrations"."metadata"->>'webhook_secret')`);
  });

  it('keeps the existing platform_integrations indexes and constraints unchanged', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect([...indexes.keys()]).toEqual([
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
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: [{ name: 'platform', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    const checks = getTableConfig(schema.platform_integrations).checks.map(check => check.name);
    expect(checks).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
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
    expect(entry.idx).toBe(496);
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: SNAPSHOT_SECRET_EXPRESSION,
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: PREDICATE,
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
    expect(latest.tag).toBe(MIGRATION_TAG);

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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE "platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL;`,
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

  it('aligns the index predicate with findGitLabIntegrationByWebhookToken', () => {
    const constantsSource = readWebSource('integrations/core/constants.ts');
    expect(constantsSource).toContain("GITLAB: 'gitlab'");

    const querySource = readWebSource('integrations/db/platform-integrations.ts');
    const functionStart = querySource.indexOf(
      'export async function findGitLabIntegrationByWebhookToken'
    );
    if (functionStart < 0) throw new Error('missing findGitLabIntegrationByWebhookToken');
    const functionEnd = querySource.indexOf('\n}', functionStart);
    const functionSource = querySource.slice(functionStart, functionEnd + 2);
    expect(functionSource).toContain('eq(platform_integrations.platform, PLATFORM.GITLAB)');
    expect(functionSource).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(functionSource).toContain('.orderBy(platform_integrations.id)');
    expect(functionSource).toContain('.limit(1)');
    expect(functionSource).not.toContain('eq(platform_integrations.integration_status');
    expect(functionSource).not.toContain('isNull(');
  });

  it('reduces lookup scan work without changing query semantics', () => {
    const rows: IntegrationRow[] = [];
    for (let i = 0; i < 1000; i++) {
      rows.push({
        id: `id-${i.toString().padStart(4, '0')}`,
        platform: i % 2 === 0 ? 'gitlab' : 'bitbucket',
        integration_status: i % 3 === 0 ? 'suspended' : 'active',
        metadata: i % 7 === 0 ? { auth_type: 'oauth' } : { webhook_secret: `secret-${i}` },
      });
    }
    rows.push({
      id: '000-other-platform',
      platform: 'bitbucket',
      integration_status: 'active',
      metadata: { webhook_secret: 'secret-2' },
    });
    rows.push(
      {
        id: 'tie-b',
        platform: 'gitlab',
        integration_status: 'suspended',
        metadata: { webhook_secret: 'secret-shared' },
      },
      {
        id: 'tie-a',
        platform: 'gitlab',
        integration_status: 'active',
        metadata: { webhook_secret: 'secret-shared' },
      },
      {
        id: '000-no-metadata',
        platform: 'gitlab',
        integration_status: 'active',
        metadata: null,
      }
    );

    const indexes = indexDefinitions(schema.platform_integrations);
    const target = indexes.get(INDEX_NAME);
    const platformOnly = indexes.get('IDX_platform_integrations_platform');
    if (!target || !platformOnly) throw new Error('missing platform_integrations index');

    const targetLookup = planGitLabWebhookSecretLookup(target, rows, 'secret-2');
    expect(targetLookup).toEqual({ probedRows: 1, resultId: 'id-0002' });

    const inactiveLookup = planGitLabWebhookSecretLookup(target, rows, 'secret-6');
    expect(inactiveLookup).toEqual({ probedRows: 1, resultId: 'id-0006' });

    const tieLookup = planGitLabWebhookSecretLookup(target, rows, 'secret-shared');
    expect(tieLookup).toEqual({ probedRows: 2, resultId: 'tie-a' });

    expect(planGitLabWebhookSecretLookup(target, rows, 'secret-unknown')).toEqual({
      probedRows: 0,
      resultId: null,
    });
    expect(planGitLabWebhookSecretLookup(target, rows, 'secret-7')).toEqual({
      probedRows: 0,
      resultId: null,
    });
    expect(planGitLabWebhookSecretLookup(target, rows, 'secret-14')).toEqual({
      probedRows: 0,
      resultId: null,
    });

    const platformOnlyLookup = planGitLabWebhookSecretLookup(platformOnly, rows, 'secret-2');
    expect(platformOnlyLookup.resultId).toBe('id-0002');
    expect(platformOnlyLookup.probedRows).toBeGreaterThan(rows.length / 4);
    expect(targetLookup.probedRows).toBeLessThan(platformOnlyLookup.probedRows / 5);

    const bestProbedRows = Math.min(
      ...[...indexes.values()].map(
        index => planGitLabWebhookSecretLookup(index, rows, 'secret-2').probedRows
      )
    );
    expect(bestProbedRows).toBe(1);
  });
});
