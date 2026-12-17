/**
 * Guards the concurrent partial expression index for
 * `findGitLabIntegrationByWebhookToken()`:
 * `IDX_platform_integrations_gitlab_webhook_secret` on
 * `platform_integrations (("metadata"->>'webhook_secret'), id)` where the
 * platform is GitLab and the webhook secret is present.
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

const MIGRATION_TAG = '0490_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';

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
            return {
              name: typeof name === 'string' ? name : null,
              expression:
                typeof name === 'string' ? null : dialect.sqlToQuery(column as SQL).sql,
            };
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

type SyntheticIntegration = {
  id: number;
  platform: string;
  metadata: Record<string, string> | null;
};

function planWork(
  index: {
    columns: { name: string | null; expression: string | null }[];
    where: WhereQuery | null;
  },
  rows: SyntheticIntegration[],
  token: string
) {
  const hasSecretExpression = index.columns.some(column =>
    column.expression?.includes(`metadata"->>'webhook_secret'`)
  );
  const hasId = index.columns.some(column => column.name === 'id');

  if (
    hasSecretExpression &&
    hasId &&
    index.where?.sql.includes(`"platform" = 'gitlab'`) &&
    index.where.sql.includes(`metadata"->>'webhook_secret'`) &&
    index.where.sql.includes('IS NOT NULL')
  ) {
    const matching = rows.filter(
      row => row.platform === 'gitlab' && row.metadata?.webhook_secret === token
    );
    return {
      scannedEntries: matching.length,
      heapFetches: matching.length,
      jsonbExtractions: 0,
      sortComparisons: Math.max(0, matching.length - 1),
      total: matching.length * 2 + Math.max(0, matching.length - 1),
    };
  }

  if (index.columns.length === 1 && index.columns[0]?.name === 'platform') {
    const matching = rows.filter(row => row.platform === 'gitlab');
    return {
      scannedEntries: matching.length,
      heapFetches: matching.length,
      jsonbExtractions: matching.length,
      sortComparisons: Math.max(0, matching.length - 1),
      total: matching.length * 3 + Math.max(0, matching.length - 1),
    };
  }

  return {
    scannedEntries: rows.length,
    heapFetches: rows.length,
    jsonbExtractions: rows.length,
    sortComparisons: rows.length,
    total: rows.length * 4,
  };
}

describe('GitLab webhook secret index', () => {
  it('declares the concurrent partial expression index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        {
          name: null,
          expression: `("platform_integrations"."metadata"->>'webhook_secret')`,
        },
        { name: 'id', expression: null },
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"platform_integrations"."platform" = 'gitlab' AND ("platform_integrations"."metadata"->>'webhook_secret') IS NOT NULL`,
        params: [],
      },
    });
  });

  it('keeps existing platform_integrations indexes, unique indexes, and checks unchanged', () => {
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
      'IDX_platform_integrations_owned_by_org_platform',
      'IDX_platform_integrations_owned_by_user_platform',
      'IDX_platform_integrations_integration_status',
      'IDX_platform_integrations_kilo_requester',
      'IDX_platform_integrations_platform_requester',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: [{ name: 'platform', expression: null }],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const tableConfig = getTableConfig(schema.platform_integrations);
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([]);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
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
    expect(entry.idx).toBe(490);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0489_organization_seats_purchases_latest_status_index');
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
    expect(
      currentSnapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME]
    ).toEqual({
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
      where: `"platform_integrations"."platform" = 'gitlab' AND ("platform_integrations"."metadata"->>'webhook_secret') IS NOT NULL`,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE "platform_integrations"."platform" = 'gitlab' AND ("platform_integrations"."metadata"->>'webhook_secret') IS NOT NULL;`,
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

  it('aligns the index with findGitLabIntegrationByWebhookToken', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/lib/integrations/db/platform-integrations.ts'),
      'utf-8'
    );
    const start = source.indexOf('export async function findGitLabIntegrationByWebhookToken');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf('\n}', start);
    const fn = source.slice(start, end);
    expect(fn).toContain(`eq(platform_integrations.platform, PLATFORM.GITLAB)`);
    expect(fn).toContain(
      "sql`${platform_integrations.metadata}->>'webhook_secret' = ${webhookToken}`"
    );
    expect(fn).toContain('.orderBy(platform_integrations.id)');
    expect(fn).toContain('.limit(1)');
  });

  it('reduces webhook token lookup to a bounded index probe', () => {
    const rows: SyntheticIntegration[] = [];
    for (let id = 1; id <= 200; id++) {
      rows.push({
        id,
        platform: 'gitlab',
        metadata: { webhook_secret: id === 137 ? 'target-secret' : `secret-${id}` },
      });
    }
    for (let id = 201; id <= 400; id++) {
      rows.push({ id, platform: 'github', metadata: { webhook_secret: 'target-secret' } });
    }

    const indexes = indexDefinitions(schema.platform_integrations);
    const partial = indexes.get(INDEX_NAME);
    const legacyPlatform = indexes.get('IDX_platform_integrations_platform');
    if (!partial || !legacyPlatform) throw new Error('missing platform_integrations index');

    expect(planWork(partial, rows, 'target-secret')).toEqual({
      scannedEntries: 1,
      heapFetches: 1,
      jsonbExtractions: 0,
      sortComparisons: 0,
      total: 2,
    });
    const legacy = planWork(legacyPlatform, rows, 'target-secret');
    expect(legacy.scannedEntries).toBe(200);
    expect(legacy.jsonbExtractions).toBe(200);
    expect(legacy.total).toBeGreaterThan(planWork(partial, rows, 'target-secret').total * 100);
  });
});
