import { setImmediate } from 'node:timers/promises';
import { INTERNAL_READ_PROXY_TOKEN_PREFIX } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { normalizeSingleStatementSql, redactSqlPreview } from '../src/db/sql-sanitize';

describe('sql-sanitize catalog backing-function denylist', () => {
  it('rejects catalog backing functions and views by prefix or exact name', () => {
    for (const sql of [
      'SELECT * FROM pg_stat_get_activity(NULL)',
      'SELECT * FROM pg_stat_get_backend_activity(NULL)',
      'SELECT * FROM pg_stat_get_backend_client_addr(NULL)',
      'SELECT * FROM pg_stat_get_wal_senders()',
      'SELECT * FROM pg_stat_get_wal_receiver()',
      'SELECT * FROM pg_stat_get_replication_slot(NULL)',
      'SELECT * FROM pg_stat_get_subscription(NULL)',
      'SELECT * FROM pg_stat_get_subscription_stats(NULL)',
      'SELECT * FROM pg_show_all_settings()',
      'SELECT * FROM pg_show_all_file_settings()',
      "SELECT pg_get_viewdef('t'::regclass)",
      'SELECT pg_get_functiondef(1::oid)',
      "SELECT pg_identify_object('table'::regclass, 1::oid, 0)",
      'SELECT * FROM pg_hba_file_rules',
      'SELECT * FROM pg_file_settings',
      'SELECT pg_cursor()',
      'SELECT pg_prepared_statement()',
      'SELECT * FROM pg_prepared_xact()',
      'SELECT * FROM pg_lock_status()',
      'SELECT pg_backend_pid()',
      "SELECT current_setting('search_path')",
      "SELECT set_config('search_path', 'public', false)",
      "SELECT query_to_xml('SELECT 1', true, false, '')",
      'SELECT * FROM pg_catalog.pg_tables',
      'SELECT * FROM information_schema.tables',
      'SELECT * FROM pg_tables',
      'SELECT * FROM pg_views',
      'SELECT * FROM pg_proc',
      'SELECT * FROM pg_roles',
      'SELECT * FROM pg_stats',
      'SELECT * FROM pg_indexes',
      "SELECT ts_rewrite('a'::tsquery, 'SELECT ''a''::tsquery, ''b''::tsquery')",
      "SELECT * FROM crosstab('SELECT 1, 2, 3') AS t(a int, b int)",
      "SELECT * FROM extensions.crosstab2('SELECT 1, 2, 3')",
      "SELECT * FROM \"crosstab\"('SELECT 1', 'SELECT 2') AS t(a int)",
      "SELECT * FROM connectby('t', 'id', 'parent', '1', 0) AS t(id text, parent text, level int)",
      "SELECT * FROM xpath_table('id', 'doc', 't', '/a', 'true') AS t(id int, a text)",
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(false);
    }
  });

  it('rejects PREPARE/EXECUTE/DEALLOCATE leaders and executing or verbose EXPLAIN options', () => {
    for (const sql of [
      'PREPARE irp_stmt AS SELECT 1',
      'EXECUTE irp_stmt',
      'DEALLOCATE irp_stmt',
      'EXPLAIN (GENERIC_PLAN) SELECT 1',
      'EXPLAIN (VERBOSE) SELECT 1',
      'EXPLAIN (ANALYZE) SELECT 1',
      'EXPLAIN ANALYZE SELECT 1',
      'EXPLAIN (SETTINGS) SELECT 1',
      'EXPLAIN VERBOSE SELECT 1',
      'EXPLAIN SETTINGS SELECT 1',
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(false);
    }
    expect(normalizeSingleStatementSql('EXPLAIN SELECT 1').ok).toBe(true);
    expect(normalizeSingleStatementSql('EXPLAIN (FORMAT JSON) SELECT 1').ok).toBe(true);
    // Statement-leader check must not reject ordinary columns named like those keywords.
    expect(normalizeSingleStatementSql('SELECT prepare, execute FROM t').ok).toBe(true);
  });

  it('still allows harmless formatting helpers and ordinary queries', () => {
    for (const sql of [
      'SELECT pg_typeof(1)',
      'SELECT pg_size_pretty(1024)',
      'SELECT pg_column_size(payload) FROM t',
      'SELECT id, label FROM items WHERE id = $1 ORDER BY id',
      // Identity-helper names as plain columns stay readable; only call form is rejected.
      'SELECT version, current_database FROM items',
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(true);
    }
  });

  it('rejects relation/database size helpers and server identity metadata routines', () => {
    for (const sql of [
      "SELECT pg_size_pretty(pg_table_size('t'))",
      "SELECT pg_relation_size('t')",
      "SELECT pg_total_relation_size('t')",
      "SELECT pg_indexes_size('t')",
      "SELECT pg_database_size('db')",
      'SELECT version()',
      'SELECT current_database()',
      'SELECT current_schema()',
      'SELECT inet_server_addr(), inet_server_port()',
      'SELECT inet_client_addr(), inet_client_port()',
      "SELECT nextval('seq')",
      "SELECT setval('seq', 1)",
      "SELECT currval('seq')",
      'SELECT lastval()',
      'SELECT system_user',
      "SELECT has_table_privilege('t', 'select')",
      "SELECT has_column_privilege('t', 'c', 'select')",
      "SELECT to_regclass('t')",
      "SELECT to_regrole('r')",
      'SELECT obj_description(1)',
      'SELECT col_description(1, 1)',
      "SELECT shobj_description(1234, 'pg_database')",
      'SELECT row_security_active()',
      'SELECT current_user',
      'SELECT session_user',
      'SELECT current_schema',
      'SELECT current_schema()',
      'SELECT user',
      'SELECT user FROM t',
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(false);
    }
  });

  it('rejects reg* type casts and format_type catalog routines', () => {
    for (const sql of [
      "SELECT 'audit_secrets'::regclass",
      'SELECT (10::oid::regrole)::text',
      'SELECT 1::regnamespace',
      'SELECT 1::regtype',
      'SELECT 1::regproc',
      'SELECT 1::regprocedure',
      'SELECT 1::regoper',
      'SELECT 1::regoperator',
      'SELECT 1::regcollation',
      'SELECT 1::regconfig',
      'SELECT 1::regdictionary',
      'SELECT format_type(23, -1)',
      'SELECT format_type_be(23, -1)',
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(false);
    }
  });

  it('allows ordinary columns named users, qualified t.user, and quoted "user"', () => {
    for (const sql of ['SELECT users FROM t', 'SELECT t.user FROM t', 'SELECT "user" FROM t']) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(true);
    }
  });

  it('makes audit previews shape-only: identifiers and literals never survive', () => {
    expect(
      redactSqlPreview('SELECT secret_col, "weird name" FROM users WHERE email = $1 AND id = 42')
    ).toBe('SELECT ?, ? FROM ? WHERE ? = $1 AND ? = ?');
    const longPreview = redactSqlPreview(
      `SELECT ${'some_column, '.repeat(200)}x FROM secret_table_name WHERE note = 'hidden'`
    );
    expect(longPreview).not.toContain('secret_table_name');
    expect(longPreview).not.toContain('hidden');
    expect(longPreview).toContain('[tables: 1]');
    expect(longPreview.length).toBeLessThanOrEqual(512);
  });

  it('extracts relation counts from deeply nested FROMs without rescanning', () => {
    const nested = `SELECT * FROM (${'SELECT * FROM (t0) UNION ALL '.repeat(50)}SELECT * FROM t_last)`;
    const preview = redactSqlPreview(nested.repeat(4));
    expect(preview).toContain('[tables:');
    expect(preview).not.toContain('t_last');
  });

  it('rejects every canonical credential prefix and suppresses its preview', () => {
    for (const prefix of [
      ['kilo', 'irp', 'x'].join('_'),
      ['kilo', 'pat', 'x'].join('_'),
      ['kilo', 'bot', 'x'].join('_'),
      ['xaat', 'fixture'].join('-'),
      ['xapt', 'fixture'].join('-'),
      ['sntrys', 'fixture'].join('_'),
      ['sntryu', 'fixture'].join('_'),
      ['phx', 'fixture'].join('_'),
      ['postgres:', '//example.test'].join(''),
      ['postgresql:', '//example.test'].join(''),
    ]) {
      const sql = `SELECT 'prefix=${prefix}' FROM items`;
      expect(normalizeSingleStatementSql(sql).ok, prefix).toBe(false);
      expect(redactSqlPreview(sql), prefix).toBe('[redacted credential in sql]');
      expect(normalizeSingleStatementSql(sql.toUpperCase()).ok, prefix).toBe(false);
    }
  });

  it('redacts tokens built from the shared read-proxy token prefix', () => {
    const sql = `SELECT '${INTERNAL_READ_PROXY_TOKEN_PREFIX}db_abc123'`;
    expect(normalizeSingleStatementSql(sql).ok).toBe(false);
    expect(redactSqlPreview(sql)).toBe('[redacted credential in sql]');
  });

  it('rejects vertical-tab escape continuation smuggling, block comments in continuations, and pgsodium', () => {
    expect(normalizeSingleStatementSql("SELECT E'a'\n\v'\\'', pg_sleep(5) -- '").ok).toBe(false);
    expect(normalizeSingleStatementSql("SELECT E'a' /* c */\n'b\\'', pg_sleep(1) -- '").ok).toBe(
      false
    );
    expect(normalizeSingleStatementSql("SELECT * FROM pgsodium.get_named_keys('')").ok).toBe(false);
  });
  // A long non-ASCII run is one identifier token here (isIdentStart accepts code >= 0x80) and is
  // redacted to `?` before joining, so the preview's whitespace collapse never sees multi-space
  // runs. This guards linear lexing and formatting of that token plus a long comma-separated tail.
  // The per-test timeout turns a quadratic regression into a seconds-scale failure instead of a
  // hang; linear samples complete well below it.
  it(
    'redacts previews in linear time on a long non-ASCII token and a long token tail',
    { timeout: 10_000 },
    async () => {
      const measureOnce = (sql: string) => {
        const started = performance.now();
        const preview = redactSqlPreview(sql);
        return { elapsed: performance.now() - started, preview };
      };
      const makeSql = (scale: number) =>
        `SELECT ${'\u3000'.repeat(1_500 * scale)}${'x,'.repeat(7_000 * scale)} FROM items`;
      const small = makeSql(1);
      const large = makeSql(8);
      measureOnce(small);
      measureOnce(large);
      let baseline = Number.POSITIVE_INFINITY;
      let scaled = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        baseline = Math.min(baseline, measureOnce(small).elapsed);
        scaled = Math.min(scaled, measureOnce(large).elapsed);
        // eslint-disable-next-line no-await-in-loop -- yield lets a quadratic regression hit the test timeout
        await setImmediate();
      }
      // Linear lexing grows 8x for an 8x input; a quadratic rescan grows ~64x.
      const bound = baseline * 16;
      const ratio = baseline > 0 ? scaled / baseline : Number.POSITIVE_INFINITY;
      console.info(
        `growth sql-preview-whitespace: small=${baseline.toFixed(3)} large=${scaled.toFixed(3)} ratio=${ratio.toFixed(3)} bound=${bound.toFixed(3)}`
      );
      if (baseline < 2) throw new Error('baseline too small to compare: raise the input sizes');
      expect(scaled).toBeLessThan(bound);
      expect(measureOnce(large).preview.length).toBeGreaterThan(0);
    }
  );
});
