import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SQL, is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import type { IdentityStore } from '../../src/db/client';
import { notices } from '../../src/db/tables';
import { identityStoreNotices } from '../../src/notices/store';

const PENDING_CREATED_INDEX = 'notices_pending_created_idx';
const DUE_CREATED_INDEX = 'notices_due_created_idx';
const PENDING_CREATED_QUALIFIED = `"uts"."${PENDING_CREATED_INDEX}"`;
const DUE_CREATED_QUALIFIED = `"uts"."${DUE_CREATED_INDEX}"`;
const PENDING_PREDICATE = `(delivery = 'pending'::uts.notice_delivery)`;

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

async function migration0098(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0098_notices_created_at_indexes.sql')
  );
  if (!migration) throw new Error('0098 migration is missing from the Drizzle manifest');
  return migration;
}

describe('notices created_at partial indexes', () => {
  it('declares both partial indexes on the Drizzle table', () => {
    const dialect = new PgDialect();
    const indexes = new Map(
      getTableConfig(notices).indexes.map(({ config }) => [
        config.name,
        {
          columns: config.columns.map(column =>
            is(column, IndexedColumn) ? column.name : undefined
          ),
          where: is(config.where, SQL) ? dialect.sqlToQuery(config.where).sql.trim() : undefined,
        },
      ])
    );
    expect(indexes.get(PENDING_CREATED_INDEX)).toEqual({
      columns: ['created_at', 'next_attempt_at'],
      where: PENDING_PREDICATE,
    });
    expect(indexes.get(DUE_CREATED_INDEX)).toEqual({
      columns: ['next_attempt_at', 'created_at'],
      where: PENDING_PREDICATE,
    });
    for (const existing of [
      'notices_account_idx',
      'notices_due_idx',
      'notices_finished_idx',
      'notices_sending_idx',
    ]) {
      expect(indexes.has(existing)).toBe(true);
    }
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 98);
    expect(entry).toMatchObject({
      idx: 98,
      tag: '0098_notices_created_at_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 97);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const statements = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8'))
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^CREATE INDEX CONCURRENTLY "notices_(?:pending|due)_created_idx" /
      );
      expect(statement).toContain('ON "uts"."notices" USING btree');
      expect(statement).not.toMatch(/\b(?:BEGIN|COMMIT|DROP|IF NOT EXISTS)\b/i);
    }
    expect(statements[0]).toContain(`("created_at","next_attempt_at") WHERE ${PENDING_PREDICATE}`);
    expect(statements[1]).toContain(`("next_attempt_at","created_at") WHERE ${PENDING_PREDICATE}`);
  });

  it('builds the indexes outside a transaction, then records the migration', async () => {
    const migration = await migration0098();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    const firstReset = queries.findIndex(query => query.text.startsWith('RESET '));
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toBeGreaterThan(lockTimeout);
    expect(firstReset).toBeGreaterThan(creates[1]!);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(creates[1]!);
      expect(reset).toBeLessThan(insert);
    }
    expect(insert).toBeGreaterThan(firstReset);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips valid indexes and drops INVALID ones before rebuilding', async () => {
    const migration = await migration0098();
    const { client, queries, applied } = fakeClient({
      valid: { [PENDING_CREATED_QUALIFIED]: false, [DUE_CREATED_QUALIFIED]: true },
    });

    await applyMigrations(client, [migration]);

    const drop = queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${PENDING_CREATED_QUALIFIED}`
    );
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(1);
    expect(queries[creates[0]!]?.text).toContain(PENDING_CREATED_INDEX);
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(creates[0]!);
    expect(
      queries.some(query =>
        query.text.includes(`DROP INDEX CONCURRENTLY IF EXISTS ${DUE_CREATED_QUALIFIED}`)
      )
    ).toBe(false);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('emits a bounded UNION ALL of per-delivery stale settlement branches', async () => {
    const dialect = new PgDialect();
    const statements: { text: string; values: unknown[] }[] = [];
    const tx = {
      execute: async (statement: SQL) => {
        const compiled = dialect.sqlToQuery(statement);
        statements.push({ text: compiled.sql, values: compiled.params });
        return { rows: [] };
      },
    };
    const store = {
      transaction: async <Result>(work: (handle: typeof tx) => Promise<Result>) => work(tx),
    } as unknown as IdentityStore;

    await identityStoreNotices(store).claimDueNotices(10);

    expect(statements).toHaveLength(2);
    const givenUp = statements[0]!.text;
    expect(givenUp).toMatch(/WITH pending_stale AS \(/);
    expect(givenUp).toMatch(/\), sending_stale AS \(/);
    expect(givenUp).toContain('UNION ALL');
    expect(givenUp).toMatch(
      /pending_stale AS \(\s+SELECT id FROM "uts"\."notices"\s+WHERE delivery = 'pending' AND next_attempt_at <= now\(\)\s+AND created_at < now\(\) - interval '24 hours'\s+ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED\s+\)/
    );
    expect(givenUp).toMatch(
      /sending_stale AS \(\s+SELECT id FROM "uts"\."notices"\s+WHERE delivery = 'sending' AND claimed_at < now\(\) - interval '5 minutes'\s+AND \(rounds = \$\d+\s+OR created_at < now\(\) - interval '24 hours'\)\s+ORDER BY claimed_at LIMIT 500 FOR UPDATE SKIP LOCKED\s+\)/
    );
    expect(givenUp.match(/FOR UPDATE SKIP LOCKED/g)).toHaveLength(2);
    expect(givenUp).toMatch(
      /UNION ALL\s+\(SELECT id FROM sending_stale\)\s+\) AS stale_union\s+LIMIT 500\s+\) AS stale/
    );
    expect(statements[0]!.values).toEqual([expect.any(Number)]);
  });
});
