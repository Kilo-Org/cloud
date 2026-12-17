/**
 * Guards the concurrent partial index on platform_integrations
 * (platform_account_id) for legacy Discord rows that carry the guild in
 * platform_account_id only. Like `organizations-oss-sponsorship-index-migration.test.ts`
 * this reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_platform_integrations_discord_legacy_account_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_discord_legacy_account_id';
const INDEX_PREDICATE = `"platform_integrations"."platform" = 'discord' AND "platform_integrations"."platform_installation_id" IS NULL AND "platform_integrations"."platform_account_id" IS NOT NULL`;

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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of a Discord guild lookup: the canonical index covers
 * platform_installation_id, while the legacy branch filters platform_account_id
 * for Discord rows with a null installation id. Without an index for that
 * branch PostgreSQL cannot combine both branches with BitmapOr and must scan
 * every Discord integration row and sort them.
 */
function discordGuildLookupWork(
  hasLegacyIndex: boolean,
  totalDiscordRows: number,
  canonicalRows: number,
  legacyRows: number
): number {
  const canonicalVisited = canonicalRows;
  if (hasLegacyIndex) return canonicalVisited + legacyRows;
  return totalDiscordRows + Math.ceil(totalDiscordRows * 2);
}

describe('platform_integrations legacy Discord account index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    const legacyIndex = indexes.get(INDEX_NAME);
    expect(legacyIndex).toEqual({
      columns: ['platform_account_id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing platform_integrations indexes unchanged', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    expect(indexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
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
        'IDX_platform_integrations_platform_inst_id',
        'IDX_platform_integrations_platform',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("platform_account_id") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the Discord guild lookup predicates and bounds lookup work', () => {
    const discordServiceSource = readRepoFile('apps/web/src/lib/integrations/discord-service.ts');

    expect(discordServiceSource).toContain('eq(platform_integrations.platform, PLATFORM.DISCORD)');
    expect(discordServiceSource).toContain(
      'eq(platform_integrations.platform_account_id, guildId)'
    );
    expect(discordServiceSource).toContain(
      'isNull(platform_integrations.platform_installation_id)'
    );
    expect(discordServiceSource).toContain(
      'sql`${platform_integrations.platform_installation_id} IS NULL`'
    );

    const legacyIndex = indexDefinitions(schema.platform_integrations).get(INDEX_NAME);
    const indexed =
      legacyIndex?.concurrently === true &&
      legacyIndex.columns.length === 1 &&
      legacyIndex.columns[0] === 'platform_account_id' &&
      legacyIndex.where?.sql === INDEX_PREDICATE;

    const totalDiscordRows = 200_000;
    const canonicalRows = 1;
    const legacyRows = 1;

    const unindexedWork = discordGuildLookupWork(
      false,
      totalDiscordRows,
      canonicalRows,
      legacyRows
    );
    const indexedWork = discordGuildLookupWork(true, totalDiscordRows, canonicalRows, legacyRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(2);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = discordGuildLookupWork(indexed, totalDiscordRows, canonicalRows, legacyRows);
    expect(actualWork).toBe(2);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
