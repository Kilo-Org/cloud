/**
 * Guards the concurrent partial index for legacy Discord guild lookups:
 * `IDX_platform_integrations_discord_legacy_account_id` on
 * `platform_integrations (platform_account_id)` restricted to Discord rows
 * without a canonical `platform_installation_id`. Like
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

const MIGRATION_TAG = '0491_platform_integrations_discord_legacy_account_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_discord_legacy_account_id';
const LEGACY_WHERE =
  `"platform_integrations"."platform" = 'discord' AND ` +
  `"platform_integrations"."platform_installation_id" IS NULL AND ` +
  `"platform_integrations"."platform_account_id" IS NOT NULL`;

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

type PlatformIntegrationRow = {
  platform: string;
  platform_installation_id: string | null;
  platform_account_id: string | null;
};

/**
 * Counts the work a planner does for the legacy Discord branch
 * `platform = 'discord' AND platform_account_id = $1 AND
 * platform_installation_id IS NULL`. Only an index led by
 * `platform_account_id` with the matching partial predicate can serve it;
 * otherwise the whole table has to be scanned.
 */
function planLegacyDiscordAccountLookup(
  index: { columns: IndexColumn[]; where: string | null },
  rows: PlatformIntegrationRow[],
  guildId: string
) {
  const where = index.where ?? '';
  const usable =
    index.columns[0]?.name === 'platform_account_id' &&
    where.includes(`"platform_integrations"."platform" = 'discord'`) &&
    where.includes(`"platform_integrations"."platform_installation_id" IS NULL`);
  if (!usable) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(
    row =>
      row.platform === 'discord' &&
      row.platform_installation_id === null &&
      row.platform_account_id === guildId
  );
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('platform integrations discord legacy account index', () => {
  it('declares the concurrent partial index on platform_account_id', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'platform_account_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: LEGACY_WHERE,
    });
  });

  it('keeps every existing index unchanged', () => {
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
      INDEX_NAME,
      'IDX_platform_integrations_platform',
      'IDX_platform_integrations_owned_by_org_platform',
      'IDX_platform_integrations_owned_by_user_platform',
      'IDX_platform_integrations_integration_status',
      'IDX_platform_integrations_kilo_requester',
      'IDX_platform_integrations_platform_requester',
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
    expect(entry.idx).toBe(491);
    expect(entry.tag).toBe(MIGRATION_TAG);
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
        { expression: 'platform_account_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: LEGACY_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("platform_account_id") WHERE ${LEGACY_WHERE};`,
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

  it('serves the legacy Discord account branch via the partial index, not a full scan', () => {
    const rows: PlatformIntegrationRow[] = [];
    for (let guild = 0; guild < 10; guild++) {
      for (let integration = 0; integration < 500; integration++) {
        rows.push({
          platform: 'discord',
          platform_installation_id: integration === 499 ? null : `inst-${guild}-${integration}`,
          platform_account_id:
            integration === 499 ? `guild-${guild}` : `acct-${guild}-${integration}`,
        });
      }
    }

    const indexes = indexDefinitions(schema.platform_integrations);
    const legacy = indexes.get(INDEX_NAME);
    const canonical = indexes.get('IDX_platform_integrations_platform_inst_id');
    if (!legacy || !canonical) throw new Error('missing platform integrations index');

    expect(rows).toHaveLength(5000);
    expect(planLegacyDiscordAccountLookup(legacy, rows, 'guild-3')).toEqual({
      indexProbes: 1,
      heapFetches: 1,
      total: 1,
    });
    expect(planLegacyDiscordAccountLookup(canonical, rows, 'guild-3')).toEqual({
      indexProbes: 0,
      heapFetches: 5000,
      total: 5000,
    });

    const best = Math.min(
      ...[...indexes.values()].map(
        index => planLegacyDiscordAccountLookup(index, rows, 'guild-3').total
      )
    );
    expect(best).toBeLessThan(rows.length / 5);
  });
});
