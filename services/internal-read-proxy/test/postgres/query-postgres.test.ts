import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { executeReadOnlyExplain, executeReadOnlyQuery } from '../../src/db/query';
import { normalizeSingleStatementSql, redactSqlPreview } from '../../src/db/sql-sanitize';

const PG_SUPER_URL =
  process.env.DB_MIGRATION_LEASE_PG17_URL ?? process.env.DB_MIGRATION_LEASE_PG15_URL;

describe('sql-sanitize', () => {
  it('redacts string, dollar-quoted, and numeric literals while preserving parameter placeholders', () => {
    const preview = redactSqlPreview(
      `-- lookup user\nSELECT id, email FROM kilocode_users WHERE email = 'alice@example.com' AND id = $1 AND score > 42.5 /* note */ AND tag = $$secret$$`
    );
    expect(preview).not.toContain('alice@example.com');
    expect(preview).not.toContain('42.5');
    expect(preview).not.toContain('secret');
    expect(preview).toContain('$1');
    expect(preview.length).toBeLessThanOrEqual(512);
    const scrubbed = redactSqlPreview(
      'SELECT kilo_irp_db_leak, postgres://user:pass@host/db, postgresql://host/db FROM t'
    );
    expect(scrubbed).not.toMatch(/kilo_irp_|postgresql?:\/\//i);
  });
  it('rejects multiple statements and strips one trailing semicolon', () => {
    expect(normalizeSingleStatementSql('SELECT 1;')).toEqual({ ok: true, sql: 'SELECT 1' });
    expect(normalizeSingleStatementSql('SELECT 1; SELECT 2').ok).toBe(false);
    expect(normalizeSingleStatementSql("SELECT 'a;b'").ok).toBe(true);
  });
});

const pgRunner = PG_SUPER_URL ? describe : describe.skip;
pgRunner('executeReadOnlyQuery & executeReadOnlyExplain against PostgreSQL', () => {
  it('enforces single-statement extended protocol, READ ONLY, timeout, 1000-row cap, 2MB byte cap, and non-ANALYZE explain', async () => {
    if (!PG_SUPER_URL) throw new Error('missing PG URL');
    const dbName = `irp_query_test_${randomBytes(4).toString('hex')}`;
    const superClient = new pg.Client({ connectionString: PG_SUPER_URL });
    await superClient.connect();
    await superClient.query(`CREATE DATABASE ${dbName}`);
    await superClient.end();

    const dbUrl = new URL(PG_SUPER_URL);
    dbUrl.pathname = `/${dbName}`;
    const connStr = dbUrl.href;

    const setup = new pg.Client({ connectionString: connStr });
    await setup.connect();
    await setup.query('CREATE TABLE items (id int PRIMARY KEY, label text NOT NULL)');
    await setup.query(
      "INSERT INTO items SELECT g, 'item_' || g FROM generate_series(1, 1050) AS g"
    );
    await setup.end();

    try {
      // Parameterized query succeeds.
      const ok = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id, label FROM items WHERE id <= $1 ORDER BY id',
        params: [3],
      });
      expect(ok.result.status).toBe('ok');
      if (ok.result.status !== 'ok') throw new Error('expected ok');
      expect(ok.result.rowCount).toBe(3);
      expect(ok.result.truncated).toBe(false);
      expect(ok.result.rows).toEqual([
        [1, 'item_1'],
        [2, 'item_2'],
        [3, 'item_3'],
      ]);

      // Row cap: 1050 rows truncated to 1000 with truncated: true.
      const capped = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id FROM items ORDER BY id',
      });
      expect(capped.result.status).toBe('ok');
      if (capped.result.status !== 'ok') throw new Error('expected ok');
      expect(capped.result.rowCount).toBe(1000);
      expect(capped.result.truncated).toBe(true);

      // Multi-statement escape is rejected.
      const multi = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT 1; COMMIT; INSERT INTO items VALUES (9999, \'hacked\')',
      });
      expect(multi.result.status).toBe('invalid_request');

      // Utility / write statements are rejected by cursor grammar / READ ONLY.
      const writeAttempt = await executeReadOnlyQuery(connStr, {
        sql: "INSERT INTO items VALUES (9999, 'hacked') RETURNING id",
      });
      expect(writeAttempt.result.status).toBe('query_error');

      const setAttempt = await executeReadOnlyQuery(connStr, {
        sql: 'SET statement_timeout = 0',
      });
      expect(setAttempt.result.status).toBe('query_error');

      // Statement timeout fires cleanly.
      const timedOut = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT pg_sleep(2)',
        timeoutMs: 1_000,
      });
      expect(timedOut.result.status).toBe('timeout');

      // Single giant row > 2MB returns response_too_large.
      const huge = await executeReadOnlyQuery(connStr, {
        sql: "SELECT repeat('x', 2100000) AS blob",
      });
      expect(huge.result.status).toBe('response_too_large');

      // Non-executing EXPLAIN (FORMAT JSON) returns a query plan without running the query.
      const explained = await executeReadOnlyExplain(connStr, {
        sql: 'SELECT id FROM items WHERE id = $1',
        params: [1],
      });
      expect(explained.result.status).toBe('ok');
      if (explained.result.status !== 'ok') throw new Error('expected explain ok');
      expect(Array.isArray(explained.result.plan)).toBe(true);
    } finally {
      const cleanup = new pg.Client({ connectionString: PG_SUPER_URL });
      await cleanup.connect();
      await cleanup.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName]
      );
      await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await cleanup.end();
    }
  });
});
