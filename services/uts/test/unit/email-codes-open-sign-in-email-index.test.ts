import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { emailCodes } from '../../src/db/tables';

const INDEX = 'email_codes_open_sign_in_email_idx';
const PREDICATE = `((purpose = ANY (ARRAY['sign_in'::uts.email_code_purpose, 'mailbox_recovery'::uts.email_code_purpose])) AND (status = ANY (ARRAY['pending'::uts.email_code_status, 'exhausted'::uts.email_code_status])))`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."email_codes" USING btree ("email") WHERE ${PREDICATE};`;
const QUALIFIED = `"uts"."${INDEX}"`;

describe('email_codes open sign-in email index', () => {
  it('declares the partial email index on email_codes', () => {
    const config = getTableConfig(emailCodes).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const dialect = new PgDialect();
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['email']);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(PREDICATE);
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 127,
      tag: '0127_email_codes_open_sign_in_email_idx',
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await loadIndexMigration('0127_email_codes_open_sign_in_email_idx');
    await expectConcurrentIndexRun(migration, [STATEMENT]);
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await loadIndexMigration('0127_email_codes_open_sign_in_email_idx');

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    expect(validRun.queries.some(query => query.text.trim() === STATEMENT)).toBe(false);
    expect(
      validRun.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY IF EXISTS'))
    ).toBe(false);
    expect(validRun.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const invalidRun = fakeMigrationClient({ valid: false });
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
    const migration = await loadIndexMigration('0127_email_codes_open_sign_in_email_idx');
    await expectConcurrentIndexBuildFailure(migration, [STATEMENT]);
  });
});
