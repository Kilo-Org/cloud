import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations } from '../../scripts/migrator';
import { runtimeHandles } from '../../src/db/tables';
import { fakeMigrationClient, loadManifestMigration } from '../migration-support';

const INDEX = 'runtime_handles_expires_idx';
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."runtime_handles" USING btree ("expires_at");`;
const STATEMENTS = [CREATE_STATEMENT];
const QUALIFIED = `"uts"."${INDEX}"`;

describe('runtime_handles expires_at index', () => {
  it('declares the non-partial expires_at btree index on runtime_handles', () => {
    const config = getTableConfig(runtimeHandles);
    const indexes = config.indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual([INDEX]);
    const indexConfig = indexes.find(({ config }) => config.name === INDEX)!.config;
    expect(indexConfig.unique).toBe(false);
    expect(indexConfig.method).toBe('btree');
    const columns = indexConfig.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['expires_at']);
    expect(indexConfig.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 131);
    expect(entry).toMatchObject({
      idx: 131,
      version: '7',
      tag: '0131_runtime_handles_expires_idx',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 130);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      STATEMENTS
    );
    const migration = await loadManifestMigration(
      'drizzle/0131_runtime_handles_expires_idx.sql',
      '0131'
    );
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0131_runtime_handles_expires_idx.sql',
      '0131'
    );
    const { client, queries, applied } = fakeMigrationClient({
      valid: { [QUALIFIED]: undefined },
    });

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const create = queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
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

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0131_runtime_handles_expires_idx.sql',
      '0131'
    );

    const validRun = fakeMigrationClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === CREATE_STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(
        query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
      )
    ).toBe(false);

    const invalidRun = fakeMigrationClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED}`
    );
    const create = invalidRun.queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when the index build fails', async () => {
    const migration = await loadManifestMigration(
      'drizzle/0131_runtime_handles_expires_idx.sql',
      '0131'
    );
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === CREATE_STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
