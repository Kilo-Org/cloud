/**
 * Guards the concurrent partial expression index added to `platform_integrations`
 * for GitLab webhook secret lookups (`metadata->>'webhook_secret'`). Like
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

const MIGRATION_TAG = '0503_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';
const INDEX_EXPRESSION = `("platform_integrations"."metadata"->>'webhook_secret')`;
const INDEX_PREDICATE = `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

type IndexDefinition = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

type SyntheticPlatformIntegration = {
  id: string;
  platform: string;
  integration_status: 'active' | 'suspended' | 'pending';
  metadata: Record<string, unknown> | null;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.flatMap(index => {
      const name = index.config.name;
      if (!name) return [];
      const where = index.config.where;
      return [
        [
          name,
          {
            columns: index.config.columns.map(column => {
              const columnName = (column as { name?: unknown }).name;
              return typeof columnName === 'string'
                ? columnName
                : dialect.sqlToQuery(column as SQL).sql;
            }),
            unique: index.config.unique,
            concurrently: index.config.concurrently,
            where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
          },
        ] as [string, IndexDefinition],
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

function webhookSecret(row: SyntheticPlatformIntegration): string | null {
  const value = row.metadata?.webhook_secret;
  return typeof value === 'string' ? value : null;
}

function matchesDeclaredPredicate(
  whereSql: string | null,
  row: SyntheticPlatformIntegration
): boolean {
  if (!whereSql) return true;
  return whereSql.split(' AND ').every(clause => {
    const trimmed = clause.trim();
    if (trimmed === `"platform_integrations"."platform" = 'gitlab'`) {
      return row.platform === 'gitlab';
    }
    if (trimmed === `"platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`) {
      return webhookSecret(row) !== null;
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function canServeWebhookSecretLookup(index: IndexDefinition | undefined): boolean {
  if (!index?.concurrently || index.unique !== false || index.columns.length !== 2) return false;
  if (index.columns[0] !== INDEX_EXPRESSION || index.columns[1] !== 'id') return false;
  return index.where?.sql === INDEX_PREDICATE;
}

function buildPartialIndex(
  index: IndexDefinition,
  rows: SyntheticPlatformIntegration[]
): Map<string, SyntheticPlatformIntegration[]> {
  const buckets = new Map<string, SyntheticPlatformIntegration[]>();
  for (const row of rows) {
    if (!matchesDeclaredPredicate(index.where?.sql ?? null, row)) continue;
    const secret = webhookSecret(row);
    if (secret === null) continue;
    const bucket = buckets.get(secret);
    if (bucket) {
      bucket.push(row);
    } else {
      buckets.set(secret, [row]);
    }
  }
  for (const bucket of buckets.values()) {
    bucket.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }
  return buckets;
}

function scanLookup(rows: SyntheticPlatformIntegration[], token: string) {
  let work = 0;
  let match: SyntheticPlatformIntegration | null = null;
  for (const row of rows) {
    if (row.platform !== 'gitlab') continue;
    work += 1; // Fetch the GitLab row.
    work += 1; // Extract metadata->>'webhook_secret' from JSONB.
    if (webhookSecret(row) !== token) continue;
    if (match === null || row.id < match.id) match = row;
  }
  return { match, work };
}

function indexedLookup(buckets: Map<string, SyntheticPlatformIntegration[]>, token: string) {
  const bucket = buckets.get(token);
  return { match: bucket?.[0] ?? null, work: 1 };
}

describe('platform_integrations GitLab webhook secret expression index', () => {
  it('declares the non-unique concurrent partial expression index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    const webhookSecretIndex = indexes.get(INDEX_NAME);
    expect(webhookSecretIndex).toEqual({
      columns: [INDEX_EXPRESSION, 'id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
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
      'IDX_platform_integrations_github_installation_id',
      'IDX_platform_integrations_owned_by_org_platform',
      'IDX_platform_integrations_owned_by_user_platform',
      'IDX_platform_integrations_integration_status',
      'IDX_platform_integrations_kilo_requester',
      'IDX_platform_integrations_platform_requester',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_platform_integrations_github_installation_id')).toEqual({
      columns: ['github_installation_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"platform_integrations"."github_installation_id" is not null',
        params: [],
      },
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
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(503);
    expect(entry.when).toBeGreaterThan(1797530000000);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0502_snapshot.json'), 'utf-8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0503_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              columns: { expression: string; isExpression: boolean }[];
              isUnique: boolean;
              where?: string;
              concurrently: boolean;
            }
          >;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const snapshotIndex =
      currentSnapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME];
    expect(snapshotIndex).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: `("metadata"->>'webhook_secret')`,
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
        {
          expression: 'id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`,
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns the partial expression index with findGitLabIntegrationByWebhookToken', () => {
    const source = readRepoFile('apps/web/src/lib/integrations/db/platform-integrations.ts');
    const functionStart = source.indexOf(
      'export async function findGitLabIntegrationByWebhookToken'
    );
    expect(functionStart).toBeGreaterThanOrEqual(0);
    const nextExportStart = source.indexOf('\nexport ', functionStart + 1);
    const functionSource =
      nextExportStart === -1
        ? source.slice(functionStart)
        : source.slice(functionStart, nextExportStart);

    expect(functionSource).toContain('eq(platform_integrations.platform, PLATFORM.GITLAB)');
    expect(functionSource).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(functionSource).toContain('.orderBy(platform_integrations.id)');
    expect(functionSource).toContain('.limit(1)');
    expect(functionSource).not.toContain('eq(platform_integrations.integration_status');
    expect(functionSource).not.toContain('isNull(platform_integrations.suspended_at)');
  });

  it('prunes non-GitLab and secretless rows and bounds lookup work deterministically', () => {
    const rows: SyntheticPlatformIntegration[] = [];
    for (let index = 0; index < 1500; index++) {
      let webhookSecretValue = `non-gitlab-token-${index}`;
      if (index === 0) webhookSecretValue = 'shared-token';
      if (index === 1) webhookSecretValue = 'only-non-gitlab-token';
      rows.push({
        id: `a-${index.toString().padStart(6, '0')}`,
        platform: index % 2 === 0 ? 'github' : 'bitbucket',
        integration_status: 'active',
        metadata: { webhook_secret: webhookSecretValue },
      });
    }
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `b-${index.toString().padStart(6, '0')}`,
        platform: 'gitlab',
        integration_status: 'active',
        metadata: index % 2 === 0 ? null : {},
      });
    }
    for (let index = 0; index < 50; index++) {
      rows.push({
        id: `c-${index.toString().padStart(6, '0')}`,
        platform: 'gitlab',
        integration_status: index % 3 === 0 ? 'suspended' : 'active',
        metadata: { webhook_secret: `gitlab-token-${index}` },
      });
    }
    rows.push(
      {
        id: `d-000005`,
        platform: 'gitlab',
        integration_status: 'suspended',
        metadata: { webhook_secret: 'shared-token' },
      },
      {
        id: `d-000001`,
        platform: 'gitlab',
        integration_status: 'active',
        metadata: { webhook_secret: 'shared-token' },
      },
      {
        id: `d-000009`,
        platform: 'gitlab',
        integration_status: 'pending',
        metadata: { webhook_secret: 'shared-token' },
      }
    );

    const indexes = indexDefinitions(schema.platform_integrations);
    const webhookSecretIndex = indexes.get(INDEX_NAME);
    const usable = canServeWebhookSecretLookup(webhookSecretIndex);
    expect(usable).toBe(true);
    if (!webhookSecretIndex || !usable) throw new Error('missing usable webhook secret index');

    const buckets = buildPartialIndex(webhookSecretIndex, rows);
    const tokens = [
      'gitlab-token-0',
      'gitlab-token-1',
      'gitlab-token-2',
      'gitlab-token-17',
      'gitlab-token-49',
      'shared-token',
      'only-non-gitlab-token',
      'missing-token',
    ];
    const gitlabRowCount = rows.filter(row => row.platform === 'gitlab').length;
    let indexedWork = 0;
    let unindexedWork = 0;

    for (const token of tokens) {
      const scanned = scanLookup(rows, token);
      const indexed = indexedLookup(buckets, token);
      expect(indexed.match).toEqual(scanned.match);
      indexedWork += indexed.work;
      unindexedWork += scanned.work;
    }

    expect(rows).toHaveLength(2153);
    expect(gitlabRowCount).toBe(653);
    expect(scanLookup(rows, 'shared-token').match?.id).toBe('d-000001');
    expect(scanLookup(rows, 'gitlab-token-0').match?.integration_status).toBe('suspended');
    expect(scanLookup(rows, 'only-non-gitlab-token').match).toBeNull();
    expect(scanLookup(rows, 'missing-token').match).toBeNull();
    expect(indexedWork).toBe(tokens.length);
    expect(unindexedWork).toBe(gitlabRowCount * tokens.length * 2);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);
  });
});
