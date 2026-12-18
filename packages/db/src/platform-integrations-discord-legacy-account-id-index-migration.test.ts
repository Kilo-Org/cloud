/**
 * Guards the concurrent partial index added to `platform_integrations` for
 * legacy Discord guild lookups (`platform_account_id` with no
 * `platform_installation_id`). Like `migration-journal.test.ts` this reads the
 * generated files, schema definitions, and production source only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0512_platform_integrations_discord_legacy_account_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_discord_legacy_account_id';
const INDEX_WHERE = `"platform_integrations"."platform" = 'discord' AND "platform_integrations"."platform_installation_id" IS NULL AND "platform_integrations"."platform_account_id" IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const indexes = new Map<
    string,
    {
      columns: string[];
      unique: boolean;
      concurrently: boolean | undefined;
      where: WhereQuery | null;
    }
  >();
  for (const index of config.indexes) {
    const name = index.config.name;
    if (typeof name !== 'string') continue;
    const where = index.config.where;
    indexes.set(name, {
      columns: index.config.columns.map(column => {
        const columnName = (column as { name?: unknown }).name;
        return typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql;
      }),
      unique: index.config.unique,
      concurrently: index.config.concurrently,
      where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
    });
  }
  return indexes;
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type DiscordRow = {
  id: number;
  platform: string;
  platform_installation_id: string | null;
  platform_account_id: string | null;
};

function guildMatches(row: DiscordRow, guildId: string): boolean {
  return (
    row.platform === 'discord' &&
    (row.platform_installation_id === guildId ||
      (row.platform_account_id === guildId && row.platform_installation_id === null))
  );
}

function sortGuildMatches(rows: DiscordRow[]): DiscordRow[] {
  return [...rows].sort((a, b) => {
    const canonicalOrder =
      Number(a.platform_installation_id === null) - Number(b.platform_installation_id === null);
    return canonicalOrder || a.id - b.id;
  });
}

/**
 * Deterministic structural work model. The concurrent partial index covers the
 * legacy Discord branch (`platform_account_id = $1 AND
 * platform_installation_id IS NULL`), while the existing
 * `IDX_platform_integrations_platform_inst_id` index covers the canonical
 * branch. Together PostgreSQL can probe both indexes and sort only the tiny set
 * of matching rows. Without the partial index the lookup scans every Discord
 * integration and sorts all of its matches.
 */
function guildLookupWork(
  indexes: Map<string, unknown>,
  rows: DiscordRow[],
  guildId: string
): {
  rows: DiscordRow[];
  scannedRows: number;
  sortWork: number;
  total: number;
} {
  const hasLegacyIndex = indexes.has(INDEX_NAME);
  const matching = sortGuildMatches(rows.filter(row => guildMatches(row, guildId)));

  if (hasLegacyIndex) {
    const legacyMatches = rows.filter(
      row =>
        row.platform === 'discord' &&
        row.platform_installation_id === null &&
        row.platform_account_id === guildId
    );
    const canonicalMatches = rows.filter(
      row => row.platform === 'discord' && row.platform_installation_id === guildId
    );
    const candidates = sortGuildMatches([...canonicalMatches, ...legacyMatches]);
    const sortWork =
      candidates.length <= 1 ? 0 : candidates.length * Math.ceil(Math.log2(candidates.length));
    return {
      rows: candidates.slice(0, 1),
      scannedRows: candidates.length,
      sortWork,
      total: Math.ceil(Math.log2(Math.max(rows.length, 1))) + candidates.length + sortWork,
    };
  }

  const discordMatches = rows.filter(row => guildMatches(row, guildId));
  const sortWork =
    discordMatches.length <= 1
      ? 0
      : discordMatches.length * Math.ceil(Math.log2(discordMatches.length));
  return {
    rows: matching.slice(0, 1),
    scannedRows: rows.length,
    sortWork,
    total: rows.length + discordMatches.length + sortWork,
  };
}

describe('platform_integrations discord legacy account id index', () => {
  it('declares the concurrent partial legacy account index in the schema', () => {
    const indexes = indexDefinitions(schema.platform_integrations);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['platform_account_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: INDEX_WHERE,
        params: [],
      },
    });
  });

  it('keeps existing platform_integrations columns, constraints, and indexes unchanged', () => {
    const tableConfig = getTableConfig(schema.platform_integrations);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
      'created_by_user_id',
      'platform',
      'integration_type',
      'platform_installation_id',
      'platform_account_id',
      'platform_account_login',
      'permissions',
      'scopes',
      'repository_access',
      'repositories',
      'repositories_synced_at',
      'auth_invalid_at',
      'auth_invalid_reason',
      'metadata',
      'kilo_requester_user_id',
      'platform_requester_account_id',
      'integration_status',
      'suspended_at',
      'suspended_by',
      'github_app_type',
      'github_installation_id',
      'github_disconnected_at',
      'github_connection_role',
      'github_authorized_by_user_id',
      'github_authorized_user_id',
      'github_authorized_at',
      'installed_at',
      'created_at',
      'updated_at',
    ]);
    expect(tableConfig.checks.map(check => check.name)).toEqual([
      'platform_integrations_github_connection_role_check',
      'platform_integrations_owner_check',
    ]);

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
      INDEX_NAME,
      'IDX_platform_integrations_owned_by_org_platform',
      'IDX_platform_integrations_owned_by_user_platform',
      'IDX_platform_integrations_integration_status',
      'IDX_platform_integrations_kilo_requester',
      'IDX_platform_integrations_platform_requester',
    ]);
    expect(indexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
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
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(512);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0511_blocked_openai_identities');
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
      where: INDEX_WHERE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree ("platform_account_id") WHERE ${INDEX_WHERE};`,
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
    expect(sql.indexOf('BEGIN;')).toBeGreaterThan(
      sql.indexOf(`CREATE INDEX CONCURRENTLY "${INDEX_NAME}"`)
    );
  });

  it('matches the production Discord guild lookup query that uses this index', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const source = fs.readFileSync(
      path.join(root, 'apps/web/src/lib/integrations/discord-service.ts'),
      'utf-8'
    );

    const legacyStart = source.indexOf('function legacyDiscordGuildCondition');
    expect(legacyStart).toBeGreaterThan(-1);
    const legacySource = source.slice(legacyStart, source.indexOf('\n}\n', legacyStart));
    expect(legacySource).toContain('eq(platform_integrations.platform_account_id, guildId)');
    expect(legacySource).toContain('isNull(platform_integrations.platform_installation_id)');

    const recordsStart = source.indexOf('function recordsDiscordGuildCondition');
    expect(recordsStart).toBeGreaterThan(-1);
    const recordsSource = source.slice(recordsStart, source.indexOf('\n}\n', recordsStart));
    expect(recordsSource).toContain('eq(platform_integrations.platform_installation_id, guildId)');
    expect(recordsSource).toContain('legacyDiscordGuildCondition(guildId)');

    const lookupStart = source.indexOf('export async function getInstallationByGuildId');
    expect(lookupStart).toBeGreaterThan(-1);
    const lookupSource = source.slice(lookupStart, source.indexOf('\n}\n', lookupStart));
    expect(lookupSource).toContain('eq(platform_integrations.platform, PLATFORM.DISCORD)');
    expect(lookupSource).toContain('recordsDiscordGuildCondition(guildId)');
    expect(lookupSource).toContain('`${platform_integrations.platform_installation_id} IS NULL`');
    expect(lookupSource).toContain('platform_integrations.id');
    expect(lookupSource).toContain('.limit(1)');
  });

  it('reduces structural Discord guild lookup work and preserves ordering semantics', () => {
    const rows: DiscordRow[] = [];
    for (let index = 0; index < 50000; index++) {
      rows.push({
        id: index,
        platform: index % 2 === 0 ? 'github' : 'slack',
        platform_installation_id: `inst-${index}`,
        platform_account_id: `acct-${index}`,
      });
    }
    for (let index = 0; index < 5000; index++) {
      rows.push({
        id: 50000 + index,
        platform: 'discord',
        platform_installation_id: `discord-inst-${index}`,
        platform_account_id: `discord-guild-${index}`,
      });
    }
    rows.push(
      {
        id: 1,
        platform: 'discord',
        platform_installation_id: null,
        platform_account_id: 'guild-1',
      },
      {
        id: 2,
        platform: 'discord',
        platform_installation_id: null,
        platform_account_id: 'guild-2',
      },
      {
        id: 3,
        platform: 'discord',
        platform_installation_id: 'guild-1',
        platform_account_id: 'guild-1',
      },
      {
        id: 4,
        platform: 'github',
        platform_installation_id: null,
        platform_account_id: 'guild-1',
      },
      {
        id: 5,
        platform: 'discord',
        platform_installation_id: null,
        platform_account_id: null,
      }
    );

    const indexes = indexDefinitions(schema.platform_integrations);
    const indexed = guildLookupWork(indexes, rows, 'guild-1');
    const unindexed = guildLookupWork(new Map(), rows, 'guild-1');

    expect(indexes.get(INDEX_NAME)?.concurrently).toBe(true);
    // Canonical row wins over the legacy row even though the legacy row has a lower id.
    expect(indexed.rows.map(row => row.id)).toEqual([3]);
    expect(unindexed.rows.map(row => row.id)).toEqual([3]);
    expect(indexed.scannedRows).toBe(2);
    expect(indexed.total * 2).toBeLessThan(unindexed.total);
    expect(unindexed.scannedRows).toBe(rows.length);

    // A legacy-only guild resolves through the partial index; non-Discord and
    // unlinked rows are excluded from both the index and the result.
    const legacyOnly = guildLookupWork(indexes, rows, 'guild-2');
    expect(legacyOnly.rows.map(row => row.id)).toEqual([2]);
    expect(legacyOnly.scannedRows).toBe(1);
    expect(legacyOnly.total * 2).toBeLessThan(unindexed.total);

    // Missing guilds still use only the bounded index probes.
    const missing = guildLookupWork(indexes, rows, 'missing-guild');
    const missingUnindexed = guildLookupWork(new Map(), rows, 'missing-guild');
    expect(missing.rows).toEqual([]);
    expect(missing.scannedRows).toBe(0);
    expect(missing.total).toBeLessThan(missingUnindexed.total / 1000);
  });
});
