import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  attachWireByteLimit,
  executeReadOnlyExplain,
  executeReadOnlyQuery,
  executeReadOnlyQueryEncoded,
} from '../../src/db/query';
import { normalizeSingleStatementSql, redactSqlPreview } from '../../src/db/sql-sanitize';

const PG_SUPER_URL =
  process.env.DB_MIGRATION_LEASE_PG17_URL ?? process.env.DB_MIGRATION_LEASE_PG15_URL;
describe('sql-sanitize', () => {
  it('redacts string, E-escape, non-ASCII dollar-quoted, hex/numeric, and non-simple quoted literals without lexer divergence', async () => {
    const preview = redactSqlPreview(
      `-- lookup user\nSELECT id, email FROM kilocode_users WHERE email = 'alice@example.com' AND id = $1 AND score > 42.5 /* note */ AND tag = $$secret$$`
    );
    expect(preview).not.toContain('alice@example.com');
    expect(preview).not.toContain('42.5');
    expect(preview).not.toContain('secret');
    expect(preview).toContain('$1');
    expect(preview.length).toBeLessThanOrEqual(512);

    // Standard-conforming strings: backslash is literal, never escapes closing quote to leak next literal.
    const stdBackslash = redactSqlPreview(
      `SELECT * FROM t WHERE path = 'foo\\' AND email = 'leaked@example.com'`
    );
    expect(stdBackslash).not.toContain('leaked@example.com');
    expect(stdBackslash).toContain('FROM ?');

    // E'' escape strings are accepted by normalizeSingleStatementSql and redacted properly.
    expect(normalizeSingleStatementSql(`SELECT E'it\\'s'`).ok).toBe(true);
    const eStr = redactSqlPreview(`SELECT E'it\\'s', 'second@example.com' FROM users`);
    expect(eStr).not.toContain('second@example.com');
    expect(eStr).toContain('FROM ?');

    // Identifier containing `$tag$` (e.g. `e$q$`) must NOT open a dollar-quote hiding FROM clause.
    const identDollar = redactSqlPreview(`SELECT e$q$ FROM secret_table WHERE x = 'e$q$'`);
    expect(identDollar).toContain('FROM ?');
    expect(identDollar).not.toContain('secret_table');

    // Non-ASCII dollar-quote tags redact their body.
    const unicodeDollar = redactSqlPreview(`SELECT $é$pii@example.com$é$ FROM t`);
    expect(unicodeDollar).not.toContain('pii@example.com');

    // Double-quoted non-identifier PII (e.g. email) is redacted, while simple identifiers stay readable.
    const dblQuoted = redactSqlPreview(
      `SELECT "id" FROM "kilocode_users" WHERE email = "alice@example.com"`
    );
    expect(dblQuoted).not.toContain('alice@example.com');
    expect(dblQuoted).not.toContain('kilocode_users');
    expect(dblQuoted).toBe('SELECT ? FROM ? WHERE ? = ?');

    // Hex/octal/binary numeric literals redact completely (no xDEADBEEF suffix leak).
    const hexPreview = redactSqlPreview(`SELECT 0xDEADBEEF, 0b10101, 0o777 FROM t`);
    expect(hexPreview).not.toContain('DEADBEEF');
    expect(hexPreview).not.toContain('10101');

    // Full hyphenated token, token in relation position, & DSN with comma/semicolon password suppress preview completely.
    const fakeTok = ['kilo_irp', 'db', 'abc-def-ghi-' + 'A'.repeat(30)].join('_');
    const fakeTokNoHyphen = ['kilo_irp', 'db', 'B'.repeat(43)].join('_');
    const fakeDsn = ['postgres', '://', 'user', ':', 'sec,ret;pass', '@db.example/prod'].join('');
    expect(redactSqlPreview(`SELECT ${fakeTok} FROM kilocode_users`)).toBe(
      '[redacted credential in sql]'
    );
    expect(redactSqlPreview(`SELECT 1 FROM ${fakeTokNoHyphen}`)).toBe(
      '[redacted credential in sql]'
    );
    expect(redactSqlPreview(`SELECT ${fakeDsn} FROM kilocode_users`)).toBe(
      '[redacted credential in sql]'
    );
    // Comment-embedded credential marker is also rejected from execution so it cannot evade audit preview.
    expect(normalizeSingleStatementSql(`-- ${fakeTok}\nSELECT * FROM kilocode_users`).ok).toBe(
      false
    );

    // Continued E-string literals preserve backslash escape mode across newlines.
    const continuedE = redactSqlPreview("SELECT E'foo'\n'bar\\'secret_tail' FROM t");
    expect(continuedE).not.toContain('secret_tail');

    // Long SQL padded on BOTH sides still preserves FROM (derived), parenthesized JOIN, comma-separated, 3-part catalog.schema.table, and TABLE syntax.
    const paddedDerived = `SELECT ${Array.from({ length: 100 }, () => `'x'`).join(', ')} FROM (SELECT 1) AS sub JOIN joined_tbl j ON true, (left_paren_tbl JOIN right_paren_tbl ON true), ONLY secret_audit_table AS s, postgres.public.three_part_tbl t WHERE ${Array.from({ length: 100 }, () => `c = 'y'`).join(' AND ')}`;
    const paddedPreview = redactSqlPreview(paddedDerived);
    expect(paddedPreview.length).toBeLessThanOrEqual(512);
    // Shape-only: relation names never survive; only their count is appended.
    expect(paddedPreview).toContain('[tables: 5]');
    for (const name of [
      'joined_tbl',
      'left_paren_tbl',
      'right_paren_tbl',
      'secret_audit_table',
      'three_part_tbl',
    ]) {
      expect(paddedPreview).not.toContain(name);
    }
    const tableStmt = `WITH p AS (SELECT ${Array.from({ length: 250 }, () => `'x'`).join(', ')}) TABLE ONLY direct_table_read`;
    expect(redactSqlPreview(tableStmt)).toContain('[tables: 1]');
    expect(redactSqlPreview(tableStmt)).not.toContain('direct_table_read');
    expect(redactSqlPreview(tableStmt).length).toBeLessThanOrEqual(512);
    // Deeply nested opening parens before a joined relation must complete in O(N), not O(N^2).
    const parenSql = (depth: number, tail: number) =>
      `SELECT 1 FROM ${'('.repeat(depth)}nested_target${')'.repeat(depth)}${', x'.repeat(tail)}`;
    const measureParens = (sql: string) => {
      const started = performance.now();
      const preview = redactSqlPreview(sql);
      return { elapsed: performance.now() - started, preview };
    };
    const smallParens = parenSql(2_000, 120_000);
    const largeParens = parenSql(16_000, 960_000);
    measureParens(smallParens);
    measureParens(largeParens);
    let parenBaseline = Number.POSITIVE_INFINITY;
    let parenScaled = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      parenBaseline = Math.min(parenBaseline, measureParens(smallParens).elapsed);
      parenScaled = Math.min(parenScaled, measureParens(largeParens).elapsed);
      // eslint-disable-next-line no-await-in-loop -- yield lets a quadratic regression hit the test timeout
      await setImmediate();
    }
    // Linear tokenization/relation extraction grows 8x for an 8x input; a rescan per paren
    // grows ~64x.
    const parenBound = parenBaseline * 16;
    const parenRatio = parenBaseline > 0 ? parenScaled / parenBaseline : Number.POSITIVE_INFINITY;
    console.info(
      `growth sql-preview-nested-parens: small=${parenBaseline.toFixed(3)} large=${parenScaled.toFixed(3)} ratio=${parenRatio.toFixed(3)} bound=${parenBound.toFixed(3)}`
    );
    if (parenBaseline < 2) {
      throw new Error('baseline too small to compare: raise the input sizes');
    }
    expect(parenScaled).toBeLessThan(parenBound);
    const nestedPreview = measureParens(largeParens).preview;
    expect(nestedPreview).not.toContain('nested_target');
    expect(nestedPreview.length).toBeLessThanOrEqual(512);
    // Quoted alias named like a clause keyword ("where") must not terminate FROM-clause scanning.
    const quotedKeywordAlias = `SELECT ${Array.from({ length: 120 }, () => `'x'`).join(', ')} FROM base_tbl AS "where", secret_after_quoted_where_alias WHERE ${Array.from({ length: 120 }, () => `c = 'y'`).join(' AND ')}`;
    expect(redactSqlPreview(quotedKeywordAlias)).toContain('[tables: 2]');
    expect(redactSqlPreview(quotedKeywordAlias)).not.toContain('secret_after_quoted_where_alias');
  });

  it('rejects multiple statements, forbidden backend/lock/sleep/XML/ts_stat/pg_stat_get_activity/dblink functions, U& escapes, CR-comment smuggling, unbalanced parens, and row-locking clauses', () => {
    expect(normalizeSingleStatementSql('SELECT 1;')).toEqual({ ok: true, sql: 'SELECT 1' });
    expect(normalizeSingleStatementSql('SELECT 1; SELECT 2').ok).toBe(false);
    expect(normalizeSingleStatementSql("SELECT 'a;b'").ok).toBe(true);
    expect(normalizeSingleStatementSql('SELECT pg_terminate_backend(1)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_cancel_backend(1)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_activity').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_get_activity(NULL)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_advisory_lock(1)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_sleep(10)').ok).toBe(false);
    expect(normalizeSingleStatementSql("SELECT query_to_xml('SELECT 1', true, false, '')").ok).toBe(
      false
    );
    expect(normalizeSingleStatementSql("SELECT * FROM ts_stat('SELECT 1')").ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT U&"pg_\\0073leep"(1)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT 1 -- comment\r, pg_sleep(1)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT 1) AS x UNION SELECT (1').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT id FROM t FOR UPDATE').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT id FROM t FOR SHARE').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_lock_status()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_locks').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_stat_get_activity(NULL)').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_get_backend_idset()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_get_wal_senders()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_get_wal_receiver()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_stat_get_subscription()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_prepared_statement()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT pg_cursor()').ok).toBe(false);
    expect(normalizeSingleStatementSql('SELECT * FROM pg_show_all_settings()').ok).toBe(false);
  });

  it('attachWireByteLimit records tripped even when CloudflareSocket-style destroy drops the error reason', () => {
    const fakeClient = new EventEmitter();
    const fakeStream = new EventEmitter() as EventEmitter & {
      destroy: (err?: Error) => void;
      destroyed: boolean;
    };
    fakeStream.destroyed = false;
    fakeStream.destroy = () => {
      // Mirrors pg-cloudflare CloudflareSocket.destroy(reason), which closes without emitting reason.
      fakeStream.destroyed = true;
    };
    (fakeClient as unknown as { connection: { stream: typeof fakeStream } }).connection = {
      stream: fakeStream,
    };
    const handle = attachWireByteLimit(fakeClient as unknown as pg.Client, 100);
    fakeStream.emit('data', new Uint8Array(60));
    expect(handle.tripped()).toBe(false);
    handle.reset();
    fakeStream.emit('data', new Uint8Array(60));
    expect(handle.tripped()).toBe(false);
    fakeStream.emit('data', new Uint8Array(60));
    expect(handle.tripped()).toBe(true);
    expect(fakeStream.destroyed).toBe(true);
  });
});

const pgRunner = PG_SUPER_URL ? describe : describe.skip;
pgRunner('executeReadOnlyQuery & executeReadOnlyExplain against PostgreSQL', () => {
  it('enforces single-statement extended protocol, READ ONLY, timeout, 50-row cursor batching, 1000-row cap, 2MB server-side row cap, and non-ANALYZE explain', async () => {
    if (!PG_SUPER_URL) throw new Error('missing PG URL');
    const dbName = `irp_query_test_${randomBytes(4).toString('hex')}`;
    const dbUrl = new URL(PG_SUPER_URL);
    dbUrl.pathname = `/${dbName}`;
    const connStr = dbUrl.href;

    let createdDb = false;
    try {
      const superClient = new pg.Client({ connectionString: PG_SUPER_URL });
      try {
        await superClient.connect();
        await superClient.query(`CREATE DATABASE ${dbName}`);
        createdDb = true;
      } finally {
        await superClient.end().catch(() => undefined);
      }

      const setup = new pg.Client({ connectionString: connStr });
      try {
        await setup.connect();
        await setup.query('CREATE TABLE items (id int PRIMARY KEY, label text NOT NULL)');
        await setup.query(
          "INSERT INTO items SELECT g, 'item_' || g FROM generate_series(1, 1050) AS g"
        );
      } finally {
        await setup.end().catch(() => undefined);
      }

      // Parameterized query succeeds across batched cursor fetches.
      const ok = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id, label FROM items WHERE id <= $1 ORDER BY id',
        params: [120],
        maxRows: 120,
      });
      expect(ok.status).toBe('ok');
      if (ok.status === 'ok') {
        expect(ok.rowCount).toBe(120);
        expect(ok.truncated).toBe(false);
      }

      // 1,000-row cap sets truncated: true on 1,050-row result.
      const capped = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id FROM items ORDER BY id',
      });
      expect(capped.status).toBe('ok');
      if (capped.status === 'ok') {
        expect(capped.rowCount).toBe(1000);
        expect(capped.truncated).toBe(true);
      }

      // Server-side 256 KiB wire-size per-row cap rejects giant text & bytea rows before transfer.
      const giant = await executeReadOnlyQuery(connStr, {
        sql: "SELECT repeat('x', 300000) AS blob",
      });
      expect(giant.status).toBe('response_too_large');

      // Ordinary user division-by-zero returns query_error (NOT conflated with response_too_large).
      const divZero = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT 1 / 0 AS boom',
      });
      expect(divZero.status).toBe('query_error');

      // Trailing `--` line comment without semicolon works cleanly inside the cursor wrapper.
      const trailingComment = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id FROM items WHERE id = 1 -- trailing comment',
      });
      expect(trailingComment.status).toBe('ok');

      // Projection wider than 256 columns is rejected cleanly with TOO_MANY_COLUMNS.
      const wideCols = Array.from({ length: 260 }, (_, idx) => `1 AS c${idx}`).join(', ');
      const tooWide = await executeReadOnlyQuery(connStr, { sql: `SELECT ${wideCols}` });
      expect(tooWide.status).toBe('query_error');
      if (tooWide.status === 'query_error') {
        expect(tooWide.code).toBe('TOO_MANY_COLUMNS');
      }

      // Constant-folded oversized EXPLAIN plan is aborted on the wire before buffering.
      const giantExplain = await executeReadOnlyExplain(connStr, {
        sql: "SELECT 1 FROM items WHERE label = repeat('x', 3500000)",
      });
      expect(giantExplain.status).toBe('response_too_large');

      // Multi-batch large rows smoothly truncate at the 2 MiB JSON cap (returning `ok` + `truncated: true`,
      // NOT discarding the valid prefix via cumulative socket byte counting).
      const truncatingLargeRows = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, repeat('a', 180000) AS payload FROM generate_series(1, 20) AS g",
        maxRows: 20,
      });
      expect(truncatingLargeRows.status).toBe('ok');
      if (truncatingLargeRows.status === 'ok') {
        expect(truncatingLargeRows.rowCount).toBeGreaterThan(0);
        expect(truncatingLargeRows.rowCount).toBeLessThan(20);
        expect(truncatingLargeRows.truncated).toBe(true);
      }

      // Oversized lookahead row at row `maxRows + 1` preserves valid prefix with `truncated: true`.
      const lookaheadOversize = await executeReadOnlyQuery(connStr, {
        sql: "SELECT 1 AS k, 'small' AS v UNION ALL SELECT 2, repeat('z', 300000)",
        maxRows: 1,
      });
      expect(lookaheadOversize.status).toBe('ok');
      if (lookaheadOversize.status === 'ok') {
        expect(lookaheadOversize.rowCount).toBe(1);
        expect(lookaheadOversize.truncated).toBe(true);
      }
      // READ ONLY transaction blocks writes and DDL.
      const writeAttempt = await executeReadOnlyQuery(connStr, {
        sql: "INSERT INTO items (id, label) VALUES (9999, 'hack') RETURNING id",
      });
      expect(writeAttempt.status).toBe('query_error');
      // Statement timeout cancels runaway query cleanly (without pg_sleep).
      const timedOut = await executeReadOnlyQuery(connStr, {
        sql: 'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 50000000) SELECT count(*) FROM t',
        timeoutMs: 1000,
      });
      expect(timedOut.status).toBe('timeout');
      // A hard deadline already too close to run the coalesced preamble still fails as timeout
      // (covers the stalled-preamble path: nothing executes past the deadline check).
      const stalledPreamble = await executeReadOnlyQuery(
        connStr,
        { sql: 'SELECT 1 AS n' },
        { hardDeadlineMs: Date.now() + 500 }
      );
      expect(stalledPreamble.status).toBe('timeout');

      // EXPLAIN (FORMAT JSON) succeeds without executing ANALYZE, and rejects nested EXPLAIN ANALYZE.
      const explained = await executeReadOnlyExplain(connStr, {
        sql: 'SELECT id FROM items WHERE id = $1',
        params: [1],
      });
      expect(explained.status).toBe('ok');

      const nestedAnalyze = await executeReadOnlyExplain(connStr, {
        sql: 'EXPLAIN ANALYZE SELECT 1',
      });
      expect(nestedAnalyze.status).toBe('invalid_request');

      // Duplicate column names (`SELECT 1, 1`), bytea hex serialization, and bimodal row widths
      // work cleanly through the single-shot WindowAgg wrapper.
      const dupCols = await executeReadOnlyQuery(connStr, {
        sql: "SELECT 1, 1, decode('deadbeef', 'hex') AS raw_bytes",
      });
      expect(dupCols.status).toBe('ok');
      if (dupCols.status === 'ok') {
        expect(dupCols.columns).toHaveLength(3);
        expect(dupCols.rows).toEqual([[1, 1, '\\xdeadbeef']]);
        expect(dupCols.truncated).toBe(false);
      }

      // Bimodal row widths: small leading rows followed by 200 KiB rows truncate cleanly at 2 MB.
      const bimodal = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, CASE WHEN g <= 5 THEN 'tiny' ELSE repeat('b', 200000) END AS payload FROM generate_series(1, 20) AS g",
        maxRows: 20,
      });
      expect(bimodal.status).toBe('ok');
      if (bimodal.status === 'ok') {
        expect(bimodal.rowCount).toBeGreaterThan(5);
        expect(bimodal.rowCount).toBeLessThan(20);
        expect(bimodal.truncated).toBe(true);
      }

      // Single-pass `executeReadOnlyQueryEncoded` (event-only `pg.Query`: no completion
      // callback and no client `query_timeout`) retains no raw rows in `pg` and no duplicate
      // `rows` array in encoded mode, while producing byte-identical JSON to the
      // non-encoded result (modulo `durationMs`). Capture the streamed `pg.Query` to prove
      // `_accumulateRows` stayed false and its Result held 0 rows during and after streaming.
      type PgQueryInternals = {
        _accumulateRows?: boolean;
        _result?: { rows: unknown[] };
      };
      const origQueryForEncoded = pg.Client.prototype.query;
      const streamedQueries: PgQueryInternals[] = [];
      let maxRetainedRawRows = 0;
      pg.Client.prototype.query = function wrappedEncodedQuery(
        this: pg.Client,
        ...args: unknown[]
      ) {
        const [firstArg] = args;
        if (firstArg instanceof pg.Query) {
          const internals = firstArg as unknown as PgQueryInternals;
          streamedQueries.push(internals);
          firstArg.on('row', () => {
            maxRetainedRawRows = Math.max(maxRetainedRawRows, internals._result?.rows.length ?? 0);
          });
        }
        return (origQueryForEncoded as (this: pg.Client, ...a: unknown[]) => unknown).apply(
          this,
          args
        );
      } as typeof pg.Client.prototype.query;
      const encoded = await (async () => {
        try {
          return await executeReadOnlyQueryEncoded(connStr, {
            sql: 'SELECT id, label || \' "quoted" é 🚀\' AS txt FROM items WHERE id <= 10 ORDER BY id',
            maxRows: 10,
          });
        } finally {
          pg.Client.prototype.query = origQueryForEncoded;
        }
      })();
      expect(encoded.result.status).toBe('ok');
      expect(encoded.preEncodedBody).toBeDefined();
      const streamedQuery = streamedQueries[0];
      expect(streamedQuery).toBeDefined();
      expect(streamedQuery?._accumulateRows).toBe(false);
      expect(maxRetainedRawRows).toBe(0);
      expect(streamedQuery?._result?.rows).toHaveLength(0);

      const plainEncodedPeer = await executeReadOnlyQuery(connStr, {
        sql: 'SELECT id, label || \' "quoted" é 🚀\' AS txt FROM items WHERE id <= 10 ORDER BY id',
        maxRows: 10,
      });
      expect(plainEncodedPeer.status).toBe('ok');
      if (encoded.result.status === 'ok' && plainEncodedPeer.status === 'ok') {
        // Encoded mode retains no duplicate rows array; `rowCount` is authoritative and
        // the non-encoded peer keeps its `rows` intact.
        expect(encoded.result.rows).toEqual([]);
        expect(encoded.result.rowCount).toBe(10);
        expect(plainEncodedPeer.rows).toHaveLength(10);
        expect(new TextDecoder().decode(encoded.preEncodedBody)).toBe(
          JSON.stringify({ ...plainEncodedPeer, durationMs: encoded.result.durationMs })
        );
      }

      // Truncated encoded output matches the non-encoded truncated prefix exactly (same
      // `rowCount`, `truncated`, and body bytes), again with no retained `rows`.
      const encodedTruncated = await executeReadOnlyQueryEncoded(connStr, {
        sql: "SELECT g, repeat('a', 180000) AS payload FROM generate_series(1, 20) AS g",
        maxRows: 20,
      });
      const plainTruncated = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, repeat('a', 180000) AS payload FROM generate_series(1, 20) AS g",
        maxRows: 20,
      });
      expect(encodedTruncated.result.status).toBe('ok');
      expect(encodedTruncated.preEncodedBody).toBeDefined();
      if (encodedTruncated.result.status === 'ok' && plainTruncated.status === 'ok') {
        expect(encodedTruncated.result.truncated).toBe(true);
        expect(encodedTruncated.result.rowCount).toBe(plainTruncated.rowCount);
        expect(encodedTruncated.result.rowCount).toBeGreaterThan(0);
        expect(encodedTruncated.result.rowCount).toBeLessThan(20);
        expect(encodedTruncated.result.rows).toEqual([]);
        expect(new TextDecoder().decode(encodedTruncated.preEncodedBody)).toBe(
          JSON.stringify({ ...plainTruncated, durationMs: encodedTruncated.result.durationMs })
        );
      }

      // Error precedence after JSON-cap hit: a genuine PostgreSQL error raised on a later
      // row after crossing the 2 MiB cap must still fail as `query_error`, never return a
      // false-success truncated result.
      const lateError = await executeReadOnlyQueryEncoded(connStr, {
        sql: "SELECT g, repeat('a', 180000) AS payload, 1 / CASE WHEN g = 20 THEN 0 ELSE 1 END AS guard FROM generate_series(1, 20) AS g",
        maxRows: 20,
      });
      expect(lateError.result.status).toBe('query_error');
      if (lateError.result.status === 'query_error') {
        expect(lateError.result.code).toBe('22012');
      }

      // Round-trip proof: a 1,000-row query uses exactly 3 client.query exchanges (preamble,
      // single WindowAgg SELECT, ROLLBACK) instead of 254 cursor FETCH exchanges.
      const origQuery = pg.Client.prototype.query;
      let queryCallCount = 0;
      pg.Client.prototype.query = function wrappedQuery(this: pg.Client, ...args: unknown[]) {
        queryCallCount += 1;
        return (origQuery as (this: pg.Client, ...a: unknown[]) => unknown).apply(this, args);
      } as typeof pg.Client.prototype.query;
      try {
        const full1000 = await executeReadOnlyQuery(connStr, {
          sql: 'SELECT id, label FROM items ORDER BY id',
        });
        expect(full1000.status).toBe('ok');
        if (full1000.status === 'ok') {
          expect(full1000.rowCount).toBe(1000);
          expect(full1000.truncated).toBe(true);
        }
        expect(queryCallCount).toBe(3);
      } finally {
        pg.Client.prototype.query = origQuery;
      }

      // Wide 250-column × 1,000-row query fits inside the DataRow framing ceiling and returns a
      // valid JSON-truncated prefix instead of tripping a whole-query 413 socket cap.
      const wide250 = Array.from({ length: 250 }, (_, idx) => `g + ${idx} AS c${idx}`).join(', ');
      const wideResult = await executeReadOnlyQuery(connStr, {
        sql: `SELECT ${wide250} FROM generate_series(1, 1000) AS g`,
      });
      expect(wideResult.status).toBe('ok');
      if (wideResult.status === 'ok') {
        expect(wideResult.columns).toHaveLength(250);
        expect(wideResult.rowCount).toBeGreaterThan(0);
      }

      // JSONB-heavy result (~1.6× PG composite-text expansion vs compact JSON: ~2.5 MiB wire text
      // vs ~1.6 MiB JSON) returns all 1,000 rows without premature server-side text truncation.
      const pairsA = Array.from({ length: 40 }, (_, idx) => `'k${idx}', 'v${idx}'`).join(', ');
      const pairsB = Array.from({ length: 40 }, (_, idx) => `'m${idx}', 'w${idx}'`).join(', ');
      const jsonbExpr = `jsonb_build_object(${pairsA}) || jsonb_build_object(${pairsB})`;
      const jsonbResult = await executeReadOnlyQuery(connStr, {
        sql: `SELECT g, ${jsonbExpr} AS a, ${jsonbExpr} AS b FROM generate_series(1, 1000) AS g`,
      });
      expect(jsonbResult.status).toBe('ok');
      if (jsonbResult.status === 'ok') {
        expect(jsonbResult.rowCount).toBe(1000);
        expect(jsonbResult.truncated).toBe(false);
      }

      // Escape-heavy prefix (`chr(1)` expands 6× in JSON) followed by a 300 KiB row returns the
      // valid truncated prefix instead of aborting the whole query with `response_too_large`.
      const escapePrefix = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, repeat(chr(1), 100000) AS s FROM generate_series(1, 4) AS g UNION ALL SELECT 5, repeat('z', 300000)",
        maxRows: 10,
      });
      expect(escapePrefix.status).toBe('ok');
      if (escapePrefix.status === 'ok') {
        expect(escapePrefix.rowCount).toBeGreaterThan(0);
        expect(escapePrefix.rowCount).toBeLessThanOrEqual(4);
        expect(escapePrefix.truncated).toBe(true);
      }

      // Boundary escape-heavy prefix right below `floor(2MB / 6)` where `columnsJson + 128`
      // pushes JS JSON accounting over 2 MB on row 4 before the trailing 300 KiB row.
      const escapeBoundary = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, repeat(chr(1), 83329) AS s FROM generate_series(1, 4) AS g UNION ALL SELECT 5, repeat('z', 300000)",
        maxRows: 10,
      });
      expect(escapeBoundary.status).toBe('ok');
      if (escapeBoundary.status === 'ok') {
        expect(escapeBoundary.rowCount).toBe(3);
        expect(escapeBoundary.truncated).toBe(true);
      }

      // An oversized middle row after >= 341 KiB of prefix stops the result cleanly (returning
      // only the contiguous preceding prefix with `truncated: true`) and never omits the middle
      // row to return later rows as complete.
      const oversizedMiddle = await executeReadOnlyQuery(connStr, {
        sql: "SELECT g, CASE WHEN g = 3 THEN repeat('z', 300000) ELSE repeat('a', 200000) END AS s FROM generate_series(1, 5) AS g",
      });
      expect(oversizedMiddle.status).toBe('ok');
      if (oversizedMiddle.status === 'ok') {
        expect(oversizedMiddle.rows.map(r => r[0])).toEqual([1, 2]);
        expect(oversizedMiddle.rowCount).toBe(2);
        expect(oversizedMiddle.truncated).toBe(true);
      }

      // Very wide >256-column projection aborts on the first streamed row with `TOO_MANY_COLUMNS`
      // instead of buffering up to the socket ceiling and returning `response_too_large`.
      const wide400 = Array.from({ length: 400 }, (_, idx) => `g + ${idx} AS c${idx}`).join(', ');
      const tooWideManyRows = await executeReadOnlyQuery(connStr, {
        sql: `SELECT ${wide400} FROM generate_series(1, 1000) AS g`,
      });
      expect(tooWideManyRows.status).toBe('query_error');
      if (tooWideManyRows.status === 'query_error') {
        expect(tooWideManyRows.code).toBe('TOO_MANY_COLUMNS');
      }
    } finally {
      if (createdDb) {
        const cleanup = new pg.Client({ connectionString: PG_SUPER_URL });
        try {
          await cleanup.connect();
          await cleanup.query(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [dbName]
          );
          await cleanup.query(`DROP DATABASE IF EXISTS ${dbName}`);
        } finally {
          await cleanup.end().catch(() => undefined);
        }
      }
    }
  }, 30_000);
});
