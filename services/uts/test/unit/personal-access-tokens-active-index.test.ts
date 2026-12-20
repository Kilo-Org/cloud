import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations, type Migration } from '../../scripts/migrator';
import { personalAccessTokens } from '../../src/db/tables';
import { fakeMigrationClient as fakeClient, loadDrizzleMigration } from '../migration-support';

const INDEX = 'personal_access_tokens_account_expires_active_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."personal_access_tokens" USING btree ("account_id","expires_at") WHERE (status = 'active'::uts.credential_status);`;
const QUALIFIED = `"uts"."${INDEX}"`;

async function migration0134(): Promise<Migration> {
  return await loadDrizzleMigration('0134_personal_access_tokens_account_expires_active_idx.sql');
}

describe('personal_access_tokens active account/expires index', () => {
  it('declares the partial account/expires index on personal_access_tokens', () => {
    const indexes = getTableConfig(personalAccessTokens).indexes;
    expect(
      indexes.find(({ config }) => config.name === 'personal_access_tokens_account_created_idx')
    ).toBeDefined();
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['account_id', 'expires_at']);
    expect(config!.where).toBeDefined();
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(
      "(status = 'active'::uts.credential_status)"
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 134);
    expect(entry).toMatchObject({
      idx: 134,
      version: '7',
      tag: '0134_personal_access_tokens_account_expires_active_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 133);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      STATEMENT,
    ]);
    const migration = await migration0134();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await migration0134();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = queries.findIndex(query => query.text.trim() === STATEMENT);
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(create).toBeGreaterThan(lockTimeout);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(setRole).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(create);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await migration0134();

    const validRun = fakeClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    const drop = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
    expect(invalidRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migration0134();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
