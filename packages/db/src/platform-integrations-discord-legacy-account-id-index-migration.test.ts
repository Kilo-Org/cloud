/**
 * Guards the concurrent partial index for legacy Discord guild lookups on
 * `platform_integrations`. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_platform_integrations_discord_legacy_account_id_index';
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
          concurrently: index.config.concurrently ?? false,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readDiscordServiceSource(): string {
  return fs.readFileSync(
    path.join(
      __dirname,
      '..',
      '..',
      '..',
      'apps',
      'web',
      'src',
      'lib',
      'integrations',
      'discord-service.ts'
    ),
    'utf-8'
  );
}

/**
 * Deterministic model of `getInstallationByGuildId`, which runs twice per
 * Discord gateway message. The canonical composite and legacy partial indexes
 * let PostgreSQL combine both OR branches with a BitmapOr, so the lookup only
 * touches matching rows. Without the legacy partial index PostgreSQL scans
 * every Discord row, filters in the heap, and sorts.
 */
function guildLookupWork(
  legacyIndexed: boolean,
  discordRows: number,
  matchingRows: number,
  lookupsPerMessage: number
): number {
  const perLookup = legacyIndexed
    ? matchingRows + Math.ceil(matchingRows * 2)
    : discordRows + discordRows + Math.ceil(discordRows * 2);
  return perLookup * lookupsPerMessage;
}

describe('platform_integrations legacy Discord account index', () => {
  it('declares the non-unique partial concurrent index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    const legacyDiscord = indexes.get(INDEX_NAME);
    expect(legacyDiscord).toEqual({
      columns: ['platform_account_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: INDEX_PREDICATE,
        params: [],
      },
    });
  });

  it('keeps existing columns, checks, and indexes unchanged', () => {
    const config = getTableConfig(schema.platform_integrations);
    expect(config.columns.map(column => column.name)).toEqual(
      expect.arrayContaining([
        'id',
        'platform',
        'platform_installation_id',
        'platform_account_id',
        'github_installation_id',
        'integration_status',
      ])
    );
    expect(config.checks.map(check => check.name)).toEqual(
      expect.arrayContaining([
        'platform_integrations_github_connection_role_check',
        'platform_integrations_owner_check',
      ])
    );

    const indexes = indexDefinitions(schema.platform_integrations);
    expect(indexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: false,
      where: null,
    });
    expect(indexes.get(INDEX_NAME)?.unique).toBe(false);
    const uniqueAccountIndexes = [...indexes.entries()].filter(
      ([, index]) =>
        index.unique && index.columns.length === 1 && index.columns[0] === 'platform_account_id'
    );
    expect(uniqueAccountIndexes).toEqual([]);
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
    expect(entry.idx).toBe(500);
    expect(entry.when).toBeGreaterThan(previous.when);
    for (const earlier of journal.entries.filter(candidate => candidate.idx < entry.idx)) {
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
        { indexes: Record<string, { isUnique: boolean; concurrently: boolean; where: string }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const legacyDiscord =
      currentSnapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME];
    expect(legacyDiscord).toMatchObject({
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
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
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('aligns the index predicate with the Discord guild lookup queries', () => {
    const service = readDiscordServiceSource();
    expect(service).toContain(`eq(platform_integrations.platform, PLATFORM.DISCORD)`);
    expect(service).toContain('function legacyDiscordGuildCondition(guildId: string) {');
    expect(service).toContain(
      `eq(platform_integrations.platform_account_id, guildId),
    isNull(platform_integrations.platform_installation_id)`
    );
    expect(service).toContain(
      `eq(platform_integrations.platform_installation_id, guildId),
    legacyDiscordGuildCondition(guildId)`
    );
    expect(service).toContain('recordsDiscordGuildCondition(guildId)');
    expect(service).toContain(
      `sql\`\${platform_integrations.platform_installation_id} IS NULL\`,
      platform_integrations.id`
    );
    expect(service).toContain('legacyDiscordGuildCondition(guildId),');
  });

  it('bounds lookup work for legacy Discord rows', () => {
    const indexes = indexDefinitions(schema.platform_integrations);
    const legacyDiscord = indexes.get(INDEX_NAME);
    const legacyIndexed =
      legacyDiscord?.unique === false &&
      legacyDiscord.concurrently === true &&
      legacyDiscord.columns.length === 1 &&
      legacyDiscord.columns[0] === 'platform_account_id' &&
      legacyDiscord.where?.sql === INDEX_PREDICATE;

    const discordRows = 50_000;
    const matchingRows = 2;
    const lookupsPerMessage = 2;
    const indexedWork = guildLookupWork(true, discordRows, matchingRows, lookupsPerMessage);
    const unindexedWork = guildLookupWork(false, discordRows, matchingRows, lookupsPerMessage);
    expect(legacyIndexed).toBe(true);
    expect(indexedWork).toBe(12);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = guildLookupWork(legacyIndexed, discordRows, matchingRows, lookupsPerMessage);
    expect(actualWork).toBe(12);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
