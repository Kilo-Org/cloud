import { is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { IdentityStore } from '../../src/db/client';
import { notices } from '../../src/db/tables';
import { identityStoreNotices } from '../../src/notices/store';
import {
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
  type RecordedQuery,
} from './migration-test-support';

const INDEX = 'notices_pending_created_idx';
const PREDICATE = `(delivery = 'pending'::uts.notice_delivery)`;
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."notices" USING btree ("created_at","next_attempt_at") WHERE ${PREDICATE};`;
const QUALIFIED = `"uts"."${INDEX}"`;

const MIGRATION_TAG = '0128_notices_pending_created_idx';

function claimDueQueries() {
  const queries: RecordedQuery[] = [];
  const client = {
    query: async (config: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
      const text = typeof config === 'string' ? config : config.text;
      const params = typeof config === 'string' ? values : config.values;
      queries.push({ text, values: params });
      const command = text === 'COMMIT' ? 'COMMIT' : text.startsWith('BEGIN') ? 'BEGIN' : 'SELECT';
      return { rows: [], fields: [], rowCount: 0, command };
    },
  };
  return {
    queries,
    store: identityStoreNotices(new IdentityStore(client as unknown as pg.Client)),
  };
}

describe('notices pending created_at index', () => {
  it('declares the partial pending created_at index while preserving existing indexes', () => {
    const indexes = getTableConfig(notices).indexes;
    const config = indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const dialect = new PgDialect();
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['created_at', 'next_attempt_at']);
    expect(config!.where).toBeDefined();
    expect(dialect.sqlToQuery(config!.where!).sql).toBe(PREDICATE);

    const names = indexes.map(({ config }) => config.name);
    for (const existing of [
      'notices_account_idx',
      'notices_due_idx',
      'notices_finished_idx',
      'notices_sending_idx',
    ]) {
      expect(names).toContain(existing);
    }
  });

  it('ships a concurrent-index-only migration registered as idx 128', async () => {
    await assertIndexMigrationJournal({
      idx: 128,
      tag: MIGRATION_TAG,
      previousIdx: 127,
      statements: [STATEMENT],
    });
  });

  it('builds the index outside a transaction, recovers invalid indexes, and records the migration', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const run = fakeMigrationClient();
    await applyMigrations(run.client, [migration]);
    expect(run.queries.some(query => query.text === 'BEGIN')).toBe(false);
    const create = run.queries.findIndex(query => query.text.trim() === STATEMENT);
    expect(create).toBeGreaterThan(-1);
    assertMigrationRecorded(run.applied, migration);

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [STATEMENT], [QUALIFIED]);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED, STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('settles stale notices through a bounded disjoint UNION ALL before re-verifying locked rows', async () => {
    const { queries, store } = claimDueQueries();
    await store.claimDueNotices(100);

    const settlement = queries.find(query =>
      query.text.trimStart().startsWith('WITH stale_ids AS')
    );
    expect(settlement).toBeDefined();
    const text = settlement!.text;
    expect(text).toContain('UNION ALL');
    expect(text).toContain('ORDER BY created_at LIMIT 500');
    expect(text).toContain('ORDER BY claimed_at LIMIT 500');
    expect(text).toContain('ORDER BY ordered_at LIMIT 500');
    expect(text).toContain('FOR UPDATE OF stale SKIP LOCKED');
    expect(text.match(/delivery = 'pending' AND next_attempt_at <= now\(\)/g) ?? []).toHaveLength(
      1
    );
    const pendingExpired =
      text.match(/delivery = 'pending' AND created_at < now\(\) - interval '24 hours'/g) ?? [];
    expect(pendingExpired).toHaveLength(1);
    expect(text).toContain('JOIN stale_ids ON stale_ids.id = stale.id');
  });

  it.each([0, -1, 1.5, 101, Number.NaN])(
    'rejects invalid claim batch %s without querying Postgres',
    async limit => {
      const { queries, store } = claimDueQueries();
      await expect(store.claimDueNotices(limit)).rejects.toMatchObject({
        name: 'IdentityStoreError',
        failure: 'permanent',
        sqlState: '22023',
      });
      expect(queries).toEqual([]);
    }
  );
});
