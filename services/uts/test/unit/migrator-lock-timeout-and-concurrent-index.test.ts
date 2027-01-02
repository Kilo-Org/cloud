import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations, type Migration } from '../../scripts/migrator';

type RecordedQuery = { text: string; values?: unknown[]; queryMode?: string };

function fakeClient(
  options: {
    valid?: Record<string, boolean>;
    lockTimeout?: string;
    failOnCreate?: boolean;
    lockTimeoutErrors?: number;
  } = {}
) {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const valid = new Map(Object.entries(options.valid ?? {}));
  let lockTimeoutErrors = options.lockTimeoutErrors ?? 0;
  const query = async (
    config: string | { text: string; values?: unknown[]; queryMode?: string },
    values?: unknown[]
  ) => {
    const text = typeof config === 'string' ? config : config.text;
    const params = typeof config === 'string' ? values : config.values;
    const queryMode = typeof config === 'string' ? undefined : config.queryMode;
    queries.push({ text, values: params, queryMode });
    if (text === 'SELECT pg_catalog.pg_advisory_lock($1)') {
      if (lockTimeoutErrors > 0) {
        lockTimeoutErrors -= 1;
        throw Object.assign(new Error('canceling statement due to lock timeout'), {
          code: '55P03',
        });
      }
      return { rows: [] };
    }
    if (text === 'SHOW lock_timeout') {
      return { rows: [{ lock_timeout: options.lockTimeout ?? '0' }] };
    }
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

const dropIndex: Migration = {
  name: 'drizzle/0101_drop_old_idx.sql',
  sql: 'DROP INDEX CONCURRENTLY "old_idx";',
  checksum: 'drop',
};

const createIndex: Migration = {
  name: 'drizzle/0101_add_new_idx.sql',
  sql: 'CREATE INDEX CONCURRENTLY "new_idx" ON "uts"."t" ("c");',
  checksum: 'create',
};

describe('migration lock_timeout and concurrent index statements', () => {
  it('sets a 5-second local lock_timeout right after BEGIN before transactional SQL', async () => {
    const migration: Migration = {
      name: '0100_alter_table.sql',
      sql: 'ALTER TABLE "uts"."t" ADD COLUMN "y" integer;',
      checksum: 'alter',
    };
    const { client, queries } = fakeClient();

    await applyMigrations(client, [migration]);

    const begin = queries.findIndex(query => query.text === 'BEGIN');
    const lockTimeout = queries.findIndex(query => query.text === "SET LOCAL lock_timeout = '5s'");
    const sql = queries.findIndex(query => query.text === migration.sql);
    expect(begin).toBeGreaterThan(-1);
    expect(lockTimeout).toBe(begin + 1);
    expect(sql).toBeGreaterThan(lockTimeout);
  });

  it('skips absent DROP INDEX CONCURRENTLY targets but drops valid or INVALID ones', async () => {
    const absent = fakeClient();
    await applyMigrations(absent.client, [dropIndex]);
    expect(absent.queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY'))).toBe(
      false
    );
    expect(absent.queries.some(query => query.text === 'BEGIN')).toBe(false);
    expect(absent.applied).toEqual([{ name: dropIndex.name, checksum: dropIndex.checksum }]);

    for (const validity of [true, false]) {
      const existing = fakeClient({ valid: { '"old_idx"': validity } });
      await applyMigrations(existing.client, [dropIndex]);

      const drop = existing.queries.findIndex(query => query.text === dropIndex.sql);
      expect(drop).toBeGreaterThan(-1);
      expect(existing.queries[drop]).toMatchObject({ text: dropIndex.sql, queryMode: 'extended' });
      const insert = existing.queries.findIndex(query =>
        query.text.startsWith('INSERT INTO uts_migrations.applied')
      );
      const resets = existing.queries
        .map((query, index) => (query.text.startsWith('RESET ') ? index : -1))
        .filter(index => index !== -1);
      expect(resets).toHaveLength(3);
      expect(resets.every(index => index > drop && index < insert)).toBe(true);
      expect(existing.applied).toEqual([{ name: dropIndex.name, checksum: dropIndex.checksum }]);
    }
  });

  it('allows CREATE and DROP INDEX CONCURRENTLY in one non-transactional migration', async () => {
    const combined: Migration = {
      name: 'drizzle/0102_replace_idx.sql',
      sql: `${createIndex.sql}--> statement-breakpoint
${dropIndex.sql}`,
      checksum: 'combined',
    };
    const { client, queries } = fakeClient({
      valid: { '"uts"."new_idx"': false, '"old_idx"': true },
    });

    await applyMigrations(client, [combined]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const create = queries.findIndex(query => query.text === createIndex.sql);
    const drop = queries.findIndex(query => query.text === dropIndex.sql);
    expect(create).toBeGreaterThan(-1);
    expect(drop).toBeGreaterThan(create);
    expect(queries[create]?.queryMode).toBe('extended');
    expect(queries[drop]?.queryMode).toBe('extended');
  });

  it('rejects malformed DROP INDEX CONCURRENTLY statements before switching role', async () => {
    for (const statement of [
      'DROP INDEX CONCURRENTLY "uts"."a" CASCADE;',
      'DROP INDEX CONCURRENTLY "uts"."a", "uts"."b";',
      'DROP INDEX CONCURRENTLY 1idx;',
      'DROP INDEX CONCURRENTLY "uts"."a"; DROP INDEX CONCURRENTLY "uts"."b";',
    ]) {
      const invalid: Migration = {
        name: 'drizzle/0103_invalid_drop.sql',
        sql: statement,
        checksum: 'invalid',
      };
      const { client, queries } = fakeClient();

      await expect(applyMigrations(client, [invalid])).rejects.toThrow(
        'Invalid DROP INDEX CONCURRENTLY statement'
      );
      expect(queries.some(query => query.text === 'SET ROLE uts_owner')).toBe(false);
    }
  });

  it('rejects mixed DROP INDEX CONCURRENTLY before switching role', async () => {
    const mixed: Migration = {
      name: 'drizzle/0104_mixed_drop.sql',
      sql: `DROP INDEX CONCURRENTLY "uts"."a";--> statement-breakpoint
ALTER TABLE "uts"."t" ADD COLUMN "y" integer;`,
      checksum: 'mixed',
    };
    const { client, queries } = fakeClient();

    await expect(applyMigrations(client, [mixed])).rejects.toThrow(
      'may not mix DROP INDEX CONCURRENTLY with other statements'
    );
    expect(queries.some(query => query.text === 'SET ROLE uts_owner')).toBe(false);
    expect(queries.some(query => query.text.startsWith('DROP INDEX CONCURRENTLY'))).toBe(false);
    expect(queries.some(query => query.text.startsWith('ALTER TABLE'))).toBe(false);
  });

  it('keeps the existing error wording when CREATE INDEX CONCURRENTLY is mixed', async () => {
    const mixed: Migration = {
      name: 'drizzle/0104_mixed_create.sql',
      sql: `CREATE INDEX CONCURRENTLY "x_idx" ON "uts"."t" ("x");--> statement-breakpoint
ALTER TABLE "uts"."t" ADD COLUMN "y" integer;`,
      checksum: 'mixed_create',
    };
    const { client } = fakeClient();

    await expect(applyMigrations(client, [mixed])).rejects.toThrow(
      'may not mix CREATE INDEX CONCURRENTLY with other statements'
    );
  });

  it('restores a non-zero session lock_timeout after concurrent index statements', async () => {
    const success = fakeClient({ valid: { '"old_idx"': true }, lockTimeout: '5s' });
    await applyMigrations(success.client, [dropIndex]);

    const show = success.queries.findIndex(query => query.text === 'SHOW lock_timeout');
    const disable = success.queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    expect(show).toBeGreaterThan(-1);
    expect(disable).toBeGreaterThan(show);
    const restore = success.queries.findIndex(query =>
      query.text.includes("pg_catalog.set_config('lock_timeout'")
    );
    const resetRole = success.queries.findIndex(query => query.text === 'RESET ROLE');
    const insert = success.queries.findIndex(query =>
      query.text.startsWith('INSERT INTO uts_migrations.applied')
    );
    expect(restore).toBeGreaterThan(resetRole);
    expect(restore).toBeLessThan(insert);
    expect(success.queries[restore]?.values).toEqual(['5s']);

    const zero = fakeClient({ valid: { '"old_idx"': true }, lockTimeout: '0' });
    await applyMigrations(zero.client, [dropIndex]);
    expect(
      zero.queries.some(query => query.text.includes("pg_catalog.set_config('lock_timeout'"))
    ).toBe(false);

    const failure = fakeClient({ failOnCreate: true, lockTimeout: '5s' });
    await expect(applyMigrations(failure.client, [createIndex])).rejects.toThrow(
      'interrupted index build'
    );
    const failedCreate = failure.queries.findIndex(query =>
      query.text.startsWith('CREATE INDEX CONCURRENTLY')
    );
    const failedResetRole = failure.queries.findIndex(query => query.text === 'RESET ROLE');
    const failedRestore = failure.queries.findIndex(query =>
      query.text.includes("pg_catalog.set_config('lock_timeout'")
    );
    expect(failedCreate).toBeGreaterThan(-1);
    expect(failedRestore).toBeGreaterThan(failedResetRole);
    expect(failure.queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(
      false
    );
  });

  it('retries the migration advisory lock after SQLSTATE 55P03 without a deadline', async () => {
    const migration: Migration = {
      name: '0100_alter_table.sql',
      sql: 'ALTER TABLE "uts"."t" ADD COLUMN "y" integer;',
      checksum: 'alter',
    };
    const { client, queries, applied } = fakeClient({ lockTimeoutErrors: 1 });

    await applyMigrations(client, [migration]);

    const lockAttempts = queries.filter(
      query => query.text === 'SELECT pg_catalog.pg_advisory_lock($1)'
    );
    expect(lockAttempts).toHaveLength(2);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('parses ON ONLY targets with or without a separating space and qualifies by table schema', async () => {
    for (const sql of [
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY "uts"."t" ("c");',
      'CREATE INDEX CONCURRENTLY "idx" ON ONLY"uts"."t" ("c");',
    ]) {
      const only: Migration = { name: 'drizzle/0098_only.sql', sql, checksum: 'only' };
      const { client, queries } = fakeClient({ valid: { '"uts"."idx"': false } });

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
    }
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
      const { client, queries } = fakeClient();

      await expect(applyMigrations(client, [invalid])).rejects.toThrow(
        'Invalid CREATE INDEX CONCURRENTLY statement'
      );
      expect(queries.some(query => query.text.startsWith('CREATE INDEX CONCURRENTLY'))).toBe(false);
    }
  });
});
