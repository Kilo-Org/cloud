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
      "SELECT pg_size_pretty(pg_table_size('t'))",
      'SELECT pg_column_size(payload) FROM t',
      'SELECT id, label FROM items WHERE id = $1 ORDER BY id',
    ]) {
      expect(normalizeSingleStatementSql(sql).ok, sql).toBe(true);
    }
  });

  it('rejects vertical-tab escape continuation smuggling, block comments in continuations, and pgsodium', () => {
    expect(normalizeSingleStatementSql("SELECT E'a'\n\v'\\'', pg_sleep(5) -- '").ok).toBe(false);
    expect(normalizeSingleStatementSql("SELECT E'a' /* c */\n'b\\'', pg_sleep(1) -- '").ok).toBe(
      false
    );
    expect(normalizeSingleStatementSql("SELECT * FROM pgsodium.get_named_keys('')").ok).toBe(false);
  });
  it('redacts previews in linear time on long non-ASCII whitespace runs', () => {
    const huge = `SELECT ${'\u3000'.repeat(10_000)} FROM items`;
    const start = performance.now();
    const preview = redactSqlPreview(huge);
    expect(performance.now() - start).toBeLessThan(200);
    expect(preview.length).toBeGreaterThan(0);
  });
});
