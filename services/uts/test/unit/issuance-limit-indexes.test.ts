import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations } from '../../scripts/migrator';
import { authorizationCodes, refreshGrants, thirdPartyGrantFamilies } from '../../src/db/tables';
import { fakeMigrationClient, loadManifestMigration } from '../migration-support';

const ACCOUNT_EXPIRES = 'authorization_codes_account_expires_idx';
const REFRESH_REVOKED = 'refresh_grants_account_revoked_idx';
const THIRD_PARTY_REVOKED = 'third_party_grant_families_account_revoked_idx';

const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${ACCOUNT_EXPIRES}" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");`,
  `CREATE INDEX CONCURRENTLY "${REFRESH_REVOKED}" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
  `CREATE INDEX CONCURRENTLY "${THIRD_PARTY_REVOKED}" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
];
const QUALIFIED: Record<string, string> = {
  [ACCOUNT_EXPIRES]: `"uts"."${ACCOUNT_EXPIRES}"`,
  [REFRESH_REVOKED]: `"uts"."${REFRESH_REVOKED}"`,
  [THIRD_PARTY_REVOKED]: `"uts"."${THIRD_PARTY_REVOKED}"`,
};
const isBuild = (text: string) => STATEMENTS.some(statement => text.trim() === statement);

function indexConfig(
  table: Parameters<typeof getTableConfig>[0],
  name: string
): ReturnType<typeof getTableConfig>['indexes'][number]['config'] {
  const config = getTableConfig(table).indexes.find(({ config }) => config.name === name)?.config;
  expect(config, name).toBeDefined();
  return config!;
}

function columns(config: ReturnType<typeof indexConfig>) {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    return {
      name: column.name,
      option:
        (column.indexConfig.order === 'desc' ? 1 : 0) +
        (column.indexConfig.nulls === 'first' ? 2 : 0),
    };
  });
}

describe('issuance limit indexes', () => {
  it('declares the account/expires index on authorization_codes', () => {
    const config = indexConfig(authorizationCodes, ACCOUNT_EXPIRES);
    expect(config.unique).toBe(false);
    expect(config.method).toBe('btree');
    expect(columns(config)).toEqual([
      { name: 'account_id', option: 0 },
      { name: 'expires_at', option: 0 },
    ]);
    expect(config.where).toBeUndefined();
  });

  it('declares the partial revoked indexes on refresh_grants and third_party_grant_families', () => {
    for (const [table, name] of [
      [refreshGrants, REFRESH_REVOKED],
      [thirdPartyGrantFamilies, THIRD_PARTY_REVOKED],
    ] as const) {
      const config = indexConfig(table, name);
      expect(config.unique).toBe(false);
      expect(config.method).toBe('btree');
      expect(columns(config)).toEqual([
        { name: 'account_id', option: 0 },
        { name: 'revoked_at', option: 3 },
      ]);
      expect(config.where).toBeDefined();
      expect(new PgDialect().sqlToQuery(config.where!).sql).toBe('(revoked_at IS NOT NULL)');
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 99);
    expect(entry).toMatchObject({
      idx: 99,
      version: '7',
      tag: '0099_issuance_limit_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 98);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      STATEMENTS
    );
    const migration = await loadManifestMigration(
      'drizzle/0099_issuance_limit_indexes.sql',
      '0099'
    );
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs all index builds outside a transaction with lifted timeouts, then records them', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0099_issuance_limit_indexes.sql',
      '0099'
    );
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const creates = STATEMENTS.map(statement =>
      queries.findIndex(query => query.text.trim() === statement)
    );
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    for (const create of creates) expect(create).toBeGreaterThan(lockTimeout);
    for (let i = 1; i < creates.length; i++) expect(creates[i]).toBeGreaterThan(creates[i - 1]);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[creates.length - 1]);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips already-valid indexes on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0099_issuance_limit_indexes.sql',
      '0099'
    );

    const validRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: true,
        [QUALIFIED[THIRD_PARTY_REVOKED]]: true,
      },
    });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => isBuild(query.text))).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({
      valid: {
        [QUALIFIED[ACCOUNT_EXPIRES]]: true,
        [QUALIFIED[REFRESH_REVOKED]]: false,
      },
    });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[REFRESH_REVOKED]}`
    );
    const refreshCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === STATEMENTS[1]
    );
    expect(drop).toBeGreaterThan(-1);
    expect(refreshCreate).toBeGreaterThan(drop);
    expect(
      invalidRun.queries.some(
        query =>
          query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS') &&
          query.text !== `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[REFRESH_REVOKED]}`
      )
    ).toBe(false);
    expect(invalidRun.queries.some(query => query.text.trim() === STATEMENTS[0])).toBe(false);
    expect(invalidRun.queries.some(query => query.text.trim() === STATEMENTS[2])).toBe(true);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0099_issuance_limit_indexes.sql',
      '0099'
    );
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => isBuild(query.text));
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
