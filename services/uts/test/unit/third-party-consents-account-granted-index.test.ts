import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations } from '../../scripts/migrator';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { thirdPartyConsents } from '../../src/db/tables';
import { identityStoreThirdParty } from '../../src/third-party/store';
import { fakeDatabase } from '../fake-database-support';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const INDEX = 'third_party_consents_account_granted_idx';
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."third_party_consents" USING btree ("account_id","granted_at" DESC NULLS LAST,"id") WHERE (status = 'active'::uts.credential_status);`;
const QUALIFIED = `"uts"."${INDEX}"`;
const MIGRATION_TAG = '0169_third_party_consents_account_granted_idx';

const SESSION_TOKEN_HASH = new Uint8Array(32).fill(3);
const CURSOR = {
  grantedAt: '2026-01-01T00:00:00.123456Z',
  consentId: '00000000-0000-4000-8000-000000000001',
};

function storeWithDatabase(respond: () => unknown[] = () => []) {
  const { db, queries } = fakeDatabase(respond);
  const store = {
    drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(db),
  } as unknown as IdentityStore;
  return { thirdParty: identityStoreThirdParty(store, null, null), queries };
}

describe('third_party_consents (account_id, granted_at DESC NULLS LAST, id) active index', () => {
  it('declares the ordered partial index alongside the existing active account index', () => {
    const indexes = getTableConfig(thirdPartyConsents).indexes;
    expect(indexes.map(({ config }) => config.name)).toEqual(
      expect.arrayContaining(['third_party_consents_account_idx', INDEX])
    );
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return {
        name: column.name,
        option:
          (column.indexConfig.order === 'desc' ? 1 : 0) +
          (column.indexConfig.nulls === 'first' ? 2 : 0),
      };
    });
    expect(columns).toEqual([
      { name: 'account_id', option: 0 },
      { name: 'granted_at', option: 1 },
      { name: 'id', option: 0 },
    ]);
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(
      `(status = 'active'::uts.credential_status)`
    );
  });

  it('ships a single concurrent-index statement in the Drizzle journal', async () => {
    const migration = await assertIndexMigrationJournal({
      idx: 169,
      tag: MIGRATION_TAG,
      previousIdx: 168,
      statements: [CREATE_STATEMENT],
    });
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 169);
    expect(entry).toMatchObject({
      idx: 169,
      version: '7',
      when: 1800006000000,
      tag: MIGRATION_TAG,
      breakpoints: true,
    });
    const sql = await readFile(path.join(DRIZZLE_DIR, `${MIGRATION_TAG}.sql`), 'utf8');
    expect(sql.trim()).toBe(CREATE_STATEMENT);
    expect(sql).not.toMatch(/\b(?:BEGIN|COMMIT|ROLLBACK|DROP\s+INDEX)\b/i);
    expect(migration.name).toContain(MIGRATION_TAG);
  });

  it('builds the index outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({
      valid: { [QUALIFIED]: undefined },
    });

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({
      queries,
      statements: [CREATE_STATEMENT],
      migration,
      applied,
    });
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: { [QUALIFIED]: true } });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [CREATE_STATEMENT], [QUALIFIED]);

    const invalidRun = fakeMigrationClient({ valid: { [QUALIFIED]: false } });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED, CREATE_STATEMENT);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: [CREATE_STATEMENT], applied });
  });

  it('compiles listConsents with the sargable cursor prefix and ordered index scan', async () => {
    const { thirdParty, queries } = storeWithDatabase();

    await thirdParty.listConsents(SESSION_TOKEN_HASH, CURSOR);

    expect(queries).toHaveLength(1);
    const { text, params } = queries[0];
    expect(text).toMatch(/from "uts"\."browser_sessions"/i);
    expect(text).toMatch(/left join\b/i);
    expect(text).toMatch(
      /(?:"[^"]+"\.)?"granted_?at" <= \$\d+::timestamptz AND \((?:"[^"]+"\.)?"granted_?at" < \$\d+::timestamptz OR (?:"[^"]+"\.)?"(?:consent_?id|id)" > \$\d+::uuid\)/i
    );
    expect(text).toMatch(
      /order by (?:[^,\s]+\.)?"granted_?at" desc nulls last, (?:[^,\s]+\.)?"(?:consent_?id|id)"/i
    );
    expect(params).toContain(CURSOR.grantedAt);
    expect(params).toContain(CURSOR.consentId);
  });

  it('keeps the cursor-free first page ordered without a granted_at bound', async () => {
    const { thirdParty, queries } = storeWithDatabase();

    expect(await thirdParty.listConsents(SESSION_TOKEN_HASH, null)).toBeNull();

    expect(queries).toHaveLength(1);
    const { text } = queries[0];
    expect(text).not.toContain('::timestamptz');
    expect(text).toMatch(
      /order by (?:[^,\s]+\.)?"granted_?at" desc nulls last, (?:[^,\s]+\.)?"(?:consent_?id|id)"/i
    );
  });
});
