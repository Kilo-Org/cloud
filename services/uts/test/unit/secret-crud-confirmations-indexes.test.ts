import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations, type Migration } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { secretCrudConfirmations } from '../../src/db/tables';

const BROWSER_INDEX = 'secret_crud_confirmations_browser_session_idx';
const ACCOUNT_INDEX = 'secret_crud_confirmations_account_idx';
const BROWSER_INDEX_QUALIFIED = `"uts"."${BROWSER_INDEX}"`;
const ACCOUNT_INDEX_QUALIFIED = `"uts"."${ACCOUNT_INDEX}"`;

describe('secret_crud_confirmations foreign-key indexes', () => {
  it('declares both concurrent-migration indexes on the Drizzle table', () => {
    const indexes = new Map(
      getTableConfig(secretCrudConfirmations).indexes.map(({ config }) => [
        config.name,
        config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)),
      ])
    );
    expect(indexes.get(BROWSER_INDEX)).toEqual(['browser_session_id']);
    expect(indexes.get(ACCOUNT_INDEX)).toEqual(['account_id']);
    expect(indexes.has('secret_crud_confirmations_expires_idx')).toBe(true);
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const { statements } = await expectConcurrentIndexMigration({
      idx: 97,
      tag: '0097_secret_crud_confirmations_fk_indexes',
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^CREATE INDEX CONCURRENTLY "secret_crud_confirmations_(?:browser_session|account)_idx" /
      );
      expect(statement).toContain('ON "uts"."secret_crud_confirmations" USING btree');
    }
    expect(statements[0]).toContain('("browser_session_id")');
    expect(statements[1]).toContain('("account_id")');
  });

  it('buys the indexes outside a transaction, then records the migration', async () => {
    const migration = await loadIndexMigration('0097_secret_crud_confirmations_fk_indexes');
    const statements = migration.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    await expectConcurrentIndexRun(migration, statements);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await loadIndexMigration('0097_secret_crud_confirmations_fk_indexes');
    const { client, queries, applied } = fakeMigrationClient({
      valid: { [BROWSER_INDEX_QUALIFIED]: false, [ACCOUNT_INDEX_QUALIFIED]: true },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${BROWSER_INDEX_QUALIFIED}`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(1);
    expect(queries[creates[0]!]?.text).toContain(BROWSER_INDEX);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(creates[0]!);
    expect(
      queries.some(query =>
        query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${ACCOUNT_INDEX_QUALIFIED}`)
      )
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('resets session state and records nothing when an index build fails', async () => {
    const migration = await loadIndexMigration('0097_secret_crud_confirmations_fk_indexes');
    const statements = migration.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    await expectConcurrentIndexBuildFailure(migration, statements);
  });

  it('rejects migrations that mix concurrent indexes with other statements', async () => {
    const mixed: Migration = {
      name: 'drizzle/0098_mixed.sql',
      sql: `CREATE INDEX CONCURRENTLY "x_idx" ON "uts"."t" ("x");--> statement-breakpoint
ALTER TABLE "uts"."t" ADD COLUMN "y" integer;`,
      checksum: 'mixed',
    };
    const { client, queries } = fakeMigrationClient();

    await expect(applyMigrations(client, [mixed])).rejects.toThrow(
      'may not mix CREATE INDEX CONCURRENTLY with other statements'
    );
    expect(queries.some(query => query.text === 'SET ROLE uts_owner')).toBe(false);
  });

  it('parses ON ONLY targets and qualifies the index by the table schema', async () => {
    const only: Migration = {
      name: 'drizzle/0098_only.sql',
      sql: 'CREATE INDEX CONCURRENTLY "idx" ON ONLY "uts"."t" ("c");',
      checksum: 'only',
    };
    const { client, queries } = fakeMigrationClient({ valid: { '"uts"."idx"': false } });

    await applyMigrations(client, [only]);

    const validityLookups = queries.filter(query =>
      query.text.includes('FROM pg_catalog.pg_index')
    );
    expect(validityLookups.map(query => query.values)).toEqual([['"uts"."idx"']]);
    const drop = queries.findIndex(
      query => query.text === 'DROP INDEX CONCURRENTLY IF EXISTS "uts"."idx"'
    );
    const create = queries.findIndex(query => query.text === only.sql);
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
  });

  it('parses ON ONLY targets without a separating space', async () => {
    const only: Migration = {
      name: 'drizzle/0098_only_nospace.sql',
      sql: 'CREATE INDEX CONCURRENTLY "idx" ON ONLY"uts"."t" ("c");',
      checksum: 'only_nospace',
    };
    const { client, queries } = fakeMigrationClient({ valid: { '"uts"."idx"': false } });

    await applyMigrations(client, [only]);

    const validityLookups = queries.filter(query =>
      query.text.includes('FROM pg_catalog.pg_index')
    );
    expect(validityLookups.map(query => query.values)).toEqual([['"uts"."idx"']]);
  });

  it('rejects table identifiers that continue past the concurrent index target', async () => {
    for (const statement of [
      'CREATE INDEX CONCURRENTLY "idx" ON "uts"."t"extra ("c");',
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY "uts"."t"extra ("c");',
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY "db"."uts"."t" ("c");',
    ]) {
      const invalid: Migration = {
        name: 'drizzle/0098_target.sql',
        sql: statement,
        checksum: 'target',
      };
      const { client, queries } = fakeMigrationClient();

      await expect(applyMigrations(client, [invalid])).rejects.toThrow(
        'Invalid CREATE INDEX CONCURRENTLY statement'
      );
      expect(queries.some(query => query.text.startsWith('CREATE INDEX CONCURRENTLY'))).toBe(false);
    }
  });

  it('still rejects transaction control in Drizzle migrations', async () => {
    const controlling: Migration = {
      name: 'drizzle/0098_transaction.sql',
      sql: `SELECT 1;--> statement-breakpoint
COMMIT;`,
      checksum: 'commit',
    };
    const { client } = fakeMigrationClient();

    await expect(applyMigrations(client, [controlling])).rejects.toThrow(
      'may not control transactions'
    );
  });
});
