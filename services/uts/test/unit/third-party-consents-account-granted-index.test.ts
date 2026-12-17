import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is, sql, SQL } from 'drizzle-orm';
import { getTableConfig, IndexedColumn, PgDialect } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations, type Migration } from '../../scripts/migrator';
import type { IdentityStore } from '../../src/db/client';
import { thirdPartyConsents } from '../../src/db/tables';
import { identityStoreThirdParty } from '../../src/third-party/store';

const TAG = '0109_third_party_consents_account_granted_idx';
const NEW_INDEX = 'third_party_consents_account_granted_idx';
const OLD_INDEX = 'third_party_consents_account_idx';
const dialect = new PgDialect();

function compile(value: unknown): { sql: string; params: unknown[] } {
  if (is(value, SQL)) return dialect.sqlToQuery(value);
  return dialect.sqlToQuery(sql`${value as never}`);
}

describe('third_party_consents ordered partial index and consent pagination', () => {
  it('declares the ordered partial index matching the pagination order', () => {
    const config = getTableConfig(thirdPartyConsents);
    const indexes = config.indexes.map(index => index.config);
    expect(indexes.find(index => index.name === OLD_INDEX)).toBeDefined();
    const index = indexes.find(index => index.name === NEW_INDEX);
    expect(index).toBeDefined();
    expect(index?.unique).toBe(false);
    expect(index?.method).toBe('btree');
    expect(index?.where && dialect.sqlToQuery(index.where).sql).toBe(
      "(status = 'active'::uts.credential_status)"
    );
    expect(
      index?.columns.map(column => {
        if (is(column, SQL)) return [dialect.sqlToQuery(column).sql, 0];
        if (!is(column, IndexedColumn)) throw new Error('unexpected index column');
        return [
          column.name,
          (column.indexConfig.order === 'desc' ? 1 : 0) +
            (column.indexConfig.nulls === 'first' ? 2 : 0),
        ];
      })
    ).toEqual([
      ['account_id', 0],
      ['granted_at', 1],
      ['id', 0],
    ]);
  });

  it('lists the concurrent index replacement migration in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.at(-1)).toMatchObject({ idx: 109, tag: TAG });

    const source = await readFile(path.join(DRIZZLE_DIR, `${TAG}.sql`), 'utf8');
    const statements = source
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      `CREATE INDEX CONCURRENTLY "${NEW_INDEX}" ON "uts"."third_party_consents" USING btree ("account_id","granted_at" DESC NULLS LAST,"id") WHERE (status = 'active'::uts.credential_status);`,
    ]);
    expect(source).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\b/im);
  });

  it('runs the index build outside a transaction and retries an invalid index', async () => {
    const source = await readFile(path.join(DRIZZLE_DIR, `${TAG}.sql`), 'utf8');
    const migration: Migration = {
      name: `drizzle/${TAG}.sql`,
      sql: source,
      checksum: '0109',
    };

    const fresh = fakeMigrationClient();
    await applyMigrations(fresh.client, [migration]);
    expect(fresh.queries.some(query => query.text === 'BEGIN')).toBe(false);
    const freshCreate = fresh.queries.findIndex(query =>
      query.text.startsWith('CREATE INDEX CONCURRENTLY')
    );
    expect(freshCreate).toBeGreaterThan(-1);
    expect(fresh.queries[freshCreate]?.text.trim()).toBe(
      `CREATE INDEX CONCURRENTLY "${NEW_INDEX}" ON "uts"."third_party_consents" USING btree ("account_id","granted_at" DESC NULLS LAST,"id") WHERE (status = 'active'::uts.credential_status);`
    );
    expect(fresh.queries[freshCreate]).toMatchObject({ queryMode: 'extended' });
    expect(fresh.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY'))).toBe(
      false
    );
    expect(fresh.applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);

    const retry = fakeMigrationClient({
      valid: { [`"uts"."${NEW_INDEX}"`]: false },
    });
    await applyMigrations(retry.client, [migration]);
    const rebuildDrop = retry.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS "uts"."${NEW_INDEX}"`
    );
    const rebuildCreate = retry.queries.findIndex(query =>
      query.text.startsWith('CREATE INDEX CONCURRENTLY')
    );
    expect(rebuildDrop).toBeGreaterThan(-1);
    expect(rebuildCreate).toBeGreaterThan(rebuildDrop);
    expect(retry.queries.some(query => query.text === 'BEGIN')).toBe(false);

    const failed = fakeMigrationClient({
      failOnCreate: true,
    });
    await expect(applyMigrations(failed.client, [migration])).rejects.toThrow(
      'interrupted index build'
    );
    expect(failed.applied).toEqual([]);
    expect(failed.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY'))).toBe(
      false
    );
  });

  it('uses a bounded LEFT JOIN LATERAL with a sargable keyset predicate', async () => {
    const cursor = {
      grantedAt: '2026-01-01 00:00:00.123457+00',
      consentId: '22222222-2222-4222-8222-222222222222',
    };
    const db = fakeConsentDb([
      {
        accountId: '11111111-1111-4111-8111-111111111111',
        primaryEmail: 'user@example.com',
        ssoConnectionId: null,
        ssoOrganizationId: null,
        consent: null,
      },
    ]);
    const store = identityStoreThirdParty(fakeStore(db.db), null, null);
    await store.listConsents(new Uint8Array(32).fill(1), cursor);

    const lateral = db.top.joins.find(join => join.kind === 'leftJoinLateral');
    expect(lateral).toBeDefined();
    expect(db.top.joins.some(join => join.kind === 'leftJoin')).toBe(false);
    expect(lateral?.condition && dialect.sqlToQuery(lateral.condition).sql).toBe('true');

    const subquery = db.aliased[0];
    expect(subquery).toBeDefined();
    const where = dialect.sqlToQuery(subquery!.where as SQL);
    expect(where.sql).toContain(
      '"uts"."third_party_consents"."account_id" = "uts"."browser_sessions"."account_id"'
    );
    expect(where.sql).toContain('"uts"."third_party_consents"."granted_at" <= $');
    expect(where.sql).toContain(' AND ("uts"."third_party_consents"."granted_at" < $');
    expect(where.sql).toMatch(/"uts"\."third_party_consents"\."id" > \$\d+::uuid\)/);
    expect(where.sql).not.toMatch(/granted_at" = /);
    expect(where.params.filter(value => value === cursor.grantedAt)).toHaveLength(2);
    expect(where.params).toContain(cursor.consentId);

    const orderBy = subquery!.orderBy.map(value => compile(value).sql).join(', ');
    expect(orderBy).toBe(
      '"uts"."third_party_consents"."granted_at" DESC NULLS LAST, "uts"."third_party_consents"."id"'
    );
    expect(subquery!.limit).toBe(201);
    const outerOrderBy = db.top.orderBy.map(value => compile(value).sql).join(', ');
    expect(outerOrderBy).toBe(
      '"active_consents"."grantedAt" DESC NULLS LAST, "active_consents"."consentId"'
    );

    const uncursored = fakeConsentDb([]);
    const uncursoredStore = identityStoreThirdParty(fakeStore(uncursored.db), null, null);
    await uncursoredStore.listConsents(new Uint8Array(32).fill(1));
    const uncursoredWhere = dialect.sqlToQuery(uncursored.aliased[0]!.where as SQL);
    expect(uncursoredWhere.sql).not.toContain('<= $');
    expect(uncursoredWhere.sql).not.toContain('::uuid');
  });

  it('caps pages at 200 consents, preserves microsecond cursors, and keeps the session row', async () => {
    const accountId = '11111111-1111-4111-8111-111111111111';
    const primaryEmail = 'user@example.com';
    const rows = Array.from({ length: 201 }, (_, index) => {
      const micros = String(201 - index).padStart(6, '0');
      return {
        accountId,
        primaryEmail,
        ssoConnectionId: null,
        ssoOrganizationId: null,
        consent: {
          consentId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          clientId: `client-${index + 1}`,
          clientName: 'Example',
          scopes: ['openid'],
          orgId: null,
          grantedAt: `2026-01-01 00:00:00.${micros}+00`,
        },
      };
    });
    const db = fakeConsentDb(rows);
    const store = identityStoreThirdParty(fakeStore(db.db), null, null);
    const page = await store.listConsents(new Uint8Array(32).fill(2));
    expect(page?.accountId).toBe(accountId);
    expect(page?.primaryEmail).toBe(primaryEmail);
    expect(page?.consents).toHaveLength(200);
    expect(page?.nextCursor).toEqual({
      grantedAt: rows[199]!.consent.grantedAt,
      consentId: rows[199]!.consent.consentId,
    });

    const stale = fakeConsentDb([
      { accountId, primaryEmail, ssoConnectionId: null, ssoOrganizationId: null, consent: null },
    ]);
    const staleStore = identityStoreThirdParty(fakeStore(stale.db), null, null);
    await expect(
      staleStore.listConsents(new Uint8Array(32).fill(2), {
        grantedAt: '2020-01-01 00:00:00+00',
        consentId: '33333333-3333-4333-8333-333333333333',
      })
    ).resolves.toEqual({ accountId, primaryEmail, consents: [], nextCursor: null });

    const absent = fakeConsentDb([]);
    const absentStore = identityStoreThirdParty(fakeStore(absent.db), null, null);
    await expect(absentStore.listConsents(new Uint8Array(32).fill(2))).resolves.toBeNull();
  });
});

function fakeStore(db: unknown) {
  return {
    drizzle: async <Result>(work: (db: unknown) => Promise<Result>) => work(db),
  } as unknown as IdentityStore;
}

type FakeJoin = { kind: string; table: unknown; condition?: SQL };

function fakeConsentDb(rows: Record<string, unknown>[]) {
  const aliased: {
    where?: SQL;
    orderBy: unknown[];
    limit?: number;
  }[] = [];
  const top: { joins: FakeJoin[]; orderBy: unknown[] } = { joins: [], orderBy: [] };
  const db = {
    select(fields: Record<string, unknown> = {}) {
      return selectBuilder(fields);
    },
  };
  function selectBuilder(fields: Record<string, unknown> = {}) {
    const state = {
      fields,
      joins: [] as FakeJoin[],
      where: undefined as SQL | undefined,
      orderBy: [] as unknown[],
      limit: undefined as number | undefined,
    };
    let aliasName: string | undefined;
    const builder = {
      from() {
        return builder;
      },
      innerJoin(table: unknown, condition?: SQL) {
        state.joins.push({ kind: 'innerJoin', table, condition });
        return builder;
      },
      leftJoin(table: unknown, condition?: SQL) {
        state.joins.push({ kind: 'leftJoin', table, condition });
        return builder;
      },
      leftJoinLateral(table: unknown, condition?: SQL) {
        state.joins.push({ kind: 'leftJoinLateral', table, condition });
        return builder;
      },
      where(condition: SQL) {
        state.where = condition;
        return builder;
      },
      orderBy(...columns: unknown[]) {
        state.orderBy = columns;
        return builder;
      },
      limit(count: number) {
        state.limit = count;
        return builder;
      },
      getSQL() {
        return sql`(select 1 where ${state.where ?? sql`true`})`;
      },
      as(name: string) {
        const alias = name;
        aliasName = alias;
        aliased.push({ where: state.where, orderBy: state.orderBy, limit: state.limit });
        return Object.fromEntries(
          Object.keys(fields).map(key => [
            key,
            sql`${sql.identifier(alias)}.${sql.identifier(key)}`,
          ])
        );
      },
      then(
        onFulfilled?: (value: Record<string, unknown>[]) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        if (aliasName === undefined) {
          top.joins = state.joins;
          top.orderBy = state.orderBy;
        }
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  return { db, top, aliased };
}

function fakeMigrationClient(
  options: {
    valid?: Record<string, boolean>;
    failOnCreate?: boolean;
  } = {}
) {
  const queries: { text: string; values?: unknown[]; queryMode?: string }[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
  const query = async (
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    queries.push({ text, values: params, queryMode });
    if (text === 'SELECT pg_catalog.pg_advisory_lock($1)') return { rows: [] };
    if (text === 'SHOW lock_timeout') return { rows: [{ lock_timeout: '0' }] };
    if (text.includes("to_regclass('uts_migrations.applied')")) {
      return { rows: [{ present: true }] };
    }
    if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
      return { rows: applied.map(row => ({ ...row })) };
    }
    if (text.includes('FROM pg_catalog.pg_index')) {
      const value = valid.get(params?.[0] as string);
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
