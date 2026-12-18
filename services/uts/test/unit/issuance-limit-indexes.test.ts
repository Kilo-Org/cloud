import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  thirdPartyGrantFamilies,
} from '../../src/db/tables';

const ACCOUNT_EXPIRES = 'authorization_codes_account_expires_idx';
const DEVICE_APPROVED = 'device_codes_account_approved_idx';
const REFRESH_REVOKED = 'refresh_grants_account_revoked_idx';
const THIRD_PARTY_REVOKED = 'third_party_grant_families_account_revoked_idx';

const STATEMENTS = [
  `CREATE INDEX CONCURRENTLY "${ACCOUNT_EXPIRES}" ON "uts"."authorization_codes" USING btree ("account_id","expires_at");`,
  `CREATE INDEX CONCURRENTLY "${REFRESH_REVOKED}" ON "uts"."refresh_grants" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
  `CREATE INDEX CONCURRENTLY "${THIRD_PARTY_REVOKED}" ON "uts"."third_party_grant_families" USING btree ("account_id","revoked_at" DESC NULLS FIRST) WHERE (revoked_at IS NOT NULL);`,
];
const DEVICE_STATEMENT = `CREATE INDEX CONCURRENTLY "${DEVICE_APPROVED}" ON "uts"."device_codes" USING btree ("account_id","approved_at" DESC NULLS FIRST) WHERE (approved_at IS NOT NULL);`;
const DEVICE_QUALIFIED = `"uts"."${DEVICE_APPROVED}"`;
const QUALIFIED: Record<string, string> = {
  [ACCOUNT_EXPIRES]: `"uts"."${ACCOUNT_EXPIRES}"`,
  [REFRESH_REVOKED]: `"uts"."${REFRESH_REVOKED}"`,
  [THIRD_PARTY_REVOKED]: `"uts"."${THIRD_PARTY_REVOKED}"`,
};
const isBuild = (text: string) =>
  text.trim() === DEVICE_STATEMENT ||
  STATEMENTS.some(statement => text.trim() === statement);

type RecordedQuery = { text: string; values?: unknown[] };

function fakeClient(options: { valid?: Record<string, boolean>; failOnCreate?: boolean } = {}): {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
} {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
  const query = async (
    config: string | { text: string; values?: unknown[] },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    queries.push({ text, values: params });
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const key = params?.[0] as string;
      const value = valid.get(key);
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (options.failOnCreate && text.startsWith('CREATE INDEX CONCURRENTLY')) {
      throw new Error('interrupted index build');
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

async function migration0099(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0099_issuance_limit_indexes.sql')
  );
  if (!migration) throw new Error('0099 migration is missing from the Drizzle manifest');
  return migration;
}

async function migration0117(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0117_device_codes_account_approved_idx.sql')
  );
  if (!migration) throw new Error('0117 migration is missing from the Drizzle manifest');
  return migration;
}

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
    const migration = await migration0099();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs all index builds outside a transaction with lifted timeouts, then records them', async () => {
    const migration = await migration0099();
    const { client, queries, applied } = fakeClient();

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
    const migration = await migration0099();

    const validRun = fakeClient({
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

    const invalidRun = fakeClient({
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
    const migration = await migration0099();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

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

  it('declares the partial account/approved index on device_codes', () => {
    const config = indexConfig(deviceCodes, DEVICE_APPROVED);
    expect(config.unique).toBe(false);
    expect(config.method).toBe('btree');
    expect(columns(config)).toEqual([
      { name: 'account_id', option: 0 },
      { name: 'approved_at', option: 3 },
    ]);
    expect(config.where).toBeDefined();
    expect(new PgDialect().sqlToQuery(config.where!).sql).toBe('(approved_at IS NOT NULL)');
  });

  it('ships the device_codes index migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 117);
    expect(entry).toMatchObject({
      idx: 117,
      version: '7',
      tag: '0117_device_codes_account_approved_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 116);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      DEVICE_STATEMENT,
    ]);
    const migration = await migration0117();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds the device_codes index concurrently with retry recovery', async () => {
    const migration = await migration0117();

    const fresh = fakeClient();
    await applyMigrations(fresh.client, [migration]);
    expect(fresh.queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = fresh.queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = fresh.queries.findIndex(
      query => query.text === 'SET statement_timeout = 0'
    );
    const lockTimeout = fresh.queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = fresh.queries.findIndex(query => query.text.trim() === DEVICE_STATEMENT);
    const insert = fresh.queries.findIndex(query =>
      query.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(create).toBeGreaterThan(lockTimeout);
    expect(insert).toBeGreaterThan(create);
    expect(fresh.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const valid = fakeClient({ valid: { [DEVICE_QUALIFIED]: true } });
    await applyMigrations(valid.client, [migration]);
    expect(valid.queries.some(query => query.text.trim() === DEVICE_STATEMENT)).toBe(false);
    expect(
      valid.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);

    const invalid = fakeClient({ valid: { [DEVICE_QUALIFIED]: false } });
    await applyMigrations(invalid.client, [migration]);
    const drop = invalid.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${DEVICE_QUALIFIED}`
    );
    const rebuild = invalid.queries.findIndex(query => query.text.trim() === DEVICE_STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(rebuild).toBeGreaterThan(drop);

    const failed = fakeClient({ failOnCreate: true });
    await expect(applyMigrations(failed.client, [migration])).rejects.toThrow(
      'interrupted index build'
    );
    const failedCreate = failed.queries.findIndex(query => query.text.trim() === DEVICE_STATEMENT);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      expect(failed.queries.findIndex(query => query.text === text)).toBeGreaterThan(failedCreate);
    }
    expect(failed.applied).toEqual([]);
  });
});
