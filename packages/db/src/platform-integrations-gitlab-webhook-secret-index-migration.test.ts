/**
 * Guards the concurrent partial expression index for GitLab webhook secret
 * lookups: `IDX_platform_integrations_gitlab_webhook_secret` on
 * `platform_integrations` over `(("metadata"->>'webhook_secret'), "id")`.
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

const MIGRATION_TAG = '0500_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';
const INDEXED_EXPRESSION = `("platform_integrations"."metadata"->>'webhook_secret')`;
const PREDICATE = `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`;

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

type PlatformIntegrationRow = {
  id: string;
  platform: string;
  metadata: { webhook_secret?: string } | null;
  integration_status: string | null;
};

function isIndexedGitLabWebhookSecretRow(row: PlatformIntegrationRow): boolean {
  return row.platform === 'gitlab' && row.metadata?.webhook_secret != null;
}

type LookupIndex = {
  columns: { name: string }[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: string | null;
};

function planGitLabWebhookSecretLookup(
  index: LookupIndex | undefined,
  rows: PlatformIntegrationRow[],
  webhookToken: string
) {
  const indexMatches =
    index !== undefined &&
    index.unique === false &&
    index.concurrently === true &&
    index.columns.length === 2 &&
    index.columns[0]?.name === INDEXED_EXPRESSION &&
    index.columns[1]?.name === 'id' &&
    index.where === PREDICATE;

  if (indexMatches) {
    const matches = rows
      .filter(
        row => isIndexedGitLabWebhookSecretRow(row) && row.metadata?.webhook_secret === webhookToken
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const winner = matches[0];
    return {
      indexProbes: 1,
      rowsScanned: winner ? 1 : 0,
      heapFetches: winner ? 1 : 0,
      sorts: 0,
      total: winner ? 3 : 1,
      winnerId: winner?.id ?? null,
    };
  }

  const gitlabRows = rows.filter(row => row.platform === 'gitlab');
  const matches = gitlabRows
    .filter(row => row.metadata?.webhook_secret === webhookToken)
    .sort((a, b) => a.id.localeCompare(b.id));
  const winner = matches[0];
  return {
    indexProbes: 0,
    rowsScanned: gitlabRows.length,
    heapFetches: gitlabRows.length,
    sorts: matches.length > 1 ? 1 : 0,
    total: gitlabRows.length * 2 + (matches.length > 1 ? 1 : 0),
    winnerId: winner?.id ?? null,
  };
}

describe('platform_integrations GitLab webhook secret index', () => {
  it('declares the concurrent partial expression index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: INDEXED_EXPRESSION, order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: PREDICATE,
    });

    const tableConfig = getTableConfig(schema.platform_integrations);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
    ]);
    expect(tableConfig.columns.map(column => column.name)).toContain('metadata');
    expect(tableConfig.columns.map(column => column.name)).toContain('integration_status');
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
    expect(entry.tag).toBe(MIGRATION_TAG);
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
    ) as {
      id: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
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
          expression: "(\"metadata\"->>'webhook_secret')",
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

    const currentTable = currentSnapshot.tables['public.platform_integrations'];
    const previousTable = previousSnapshot.tables['public.platform_integrations'];
    if (!currentTable || !previousTable) throw new Error('missing platform_integrations snapshot');
    const currentWithoutNewIndex = {
      ...currentTable,
      indexes: Object.fromEntries(
        Object.entries(currentTable.indexes).filter(([name]) => name !== INDEX_NAME)
      ),
    };
    expect(currentWithoutNewIndex).toEqual(previousTable);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE ${PREDICATE};`,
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

  it('aligns the partial predicate with findGitLabIntegrationByWebhookToken', () => {
    const source = readWebSource('integrations/db/platform-integrations.ts');
    const start = source.indexOf('export async function findGitLabIntegrationByWebhookToken');
    const end = source.indexOf('\n/**', start);
    if (start === -1) throw new Error('missing findGitLabIntegrationByWebhookToken');
    const lookup = source.slice(start, end === -1 ? undefined : end);

    expect(lookup).toContain('eq(platform_integrations.platform, PLATFORM.GITLAB)');
    expect(lookup).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(lookup).toContain('.orderBy(platform_integrations.id)');
    expect(lookup).toContain('.limit(1)');
    expect(lookup).not.toContain('eq(platform_integrations.integration_status');
  });

  it('bounds webhook secret lookup work and resolves by id regardless of status', () => {
    const rows: PlatformIntegrationRow[] = [];
    for (let index = 0; index < 600; index++) {
      rows.push({
        id: `gitlab-other-${index}`,
        platform: 'gitlab',
        metadata: { webhook_secret: `other-secret-${index}` },
        integration_status: 'active',
      });
    }
    for (let index = 0; index < 100; index++) {
      rows.push({
        id: `gitlab-secretless-${index}`,
        platform: 'gitlab',
        metadata: index % 2 === 0 ? null : {},
        integration_status: 'active',
      });
    }
    for (let index = 0; index < 300; index++) {
      rows.push({
        id: `github-${index}`,
        platform: 'github',
        metadata: { webhook_secret: 'target-secret' },
        integration_status: 'active',
      });
    }
    rows.push({
      id: '00000000-0000-0000-0000-0000000000a1',
      platform: 'gitlab',
      metadata: { webhook_secret: 'target-secret' },
      integration_status: 'suspended',
    });
    rows.push({
      id: '00000000-0000-0000-0000-0000000000b2',
      platform: 'gitlab',
      metadata: { webhook_secret: 'target-secret' },
      integration_status: 'active',
    });

    const indexes = indexDefinitions(schema.platform_integrations);
    const webhookSecretIndex = indexes.get(INDEX_NAME);
    const indexed = planGitLabWebhookSecretLookup(webhookSecretIndex, rows, 'target-secret');
    const sequential = planGitLabWebhookSecretLookup(undefined, rows, 'target-secret');

    expect(indexed).toEqual({
      indexProbes: 1,
      rowsScanned: 1,
      heapFetches: 1,
      sorts: 0,
      total: 3,
      winnerId: '00000000-0000-0000-0000-0000000000a1',
    });
    expect(indexed.winnerId).toBe('00000000-0000-0000-0000-0000000000a1');
    expect(sequential.total).toBeGreaterThan(indexed.total);
    expect(indexed.total).toBeLessThanOrEqual(3);

    const indexedCandidates = rows.filter(isIndexedGitLabWebhookSecretRow);
    expect(indexedCandidates).toHaveLength(602);
    expect(indexedCandidates.every(row => row.platform === 'gitlab')).toBe(true);
    expect(indexedCandidates.every(row => row.metadata?.webhook_secret != null)).toBe(true);
  });
});
