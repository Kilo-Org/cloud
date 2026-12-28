import { describe, expect, it } from 'vitest';
import { createWranglerD1 } from './wrangler-d1';
import { interpolateParams } from './wrangler-sql';

describe('interpolateParams', () => {
  it('binds bare placeholders sequentially', () => {
    expect(interpolateParams('SELECT ?, ?', [1, 'x'])).toBe("SELECT 1, 'x'");
  });

  it('binds numbered placeholders', () => {
    expect(interpolateParams('SELECT ?1, ?2', ['a', 'b'])).toBe("SELECT 'a', 'b'");
  });

  it('binds numbered placeholders by position', () => {
    expect(interpolateParams('SELECT ?2, ?1', [1, 2])).toBe('SELECT 2, 1');
  });

  it('binds repeated numbered placeholders once', () => {
    expect(interpolateParams('SELECT ?1, ?1', ['a'])).toBe("SELECT 'a', 'a'");
  });

  it('assigns bare placeholders above the highest numbered index', () => {
    expect(interpolateParams('SELECT ?1, ?', ['a', 'b'])).toBe("SELECT 'a', 'b'");
    expect(interpolateParams('SELECT ?2, ?', ['a', 'b', 'c'])).toBe("SELECT 'b', 'c'");
    expect(interpolateParams('SELECT ?3, ?1, ?', ['a', 'b', 'c', 'd'])).toBe(
      "SELECT 'c', 'a', 'd'"
    );
  });

  it('rejects missing or extra bound values', () => {
    expect(() => interpolateParams('SELECT ?1, ?2', ['a'])).toThrow('?2');
    expect(() => interpolateParams('SELECT ?1, ?', ['a'])).toThrow('?2');
    expect(() => interpolateParams('SELECT ?1', ['a', 'b'])).toThrow(
      'more bound values than placeholders'
    );
    expect(() => interpolateParams('SELECT ?1', [])).toThrow('?1');
  });

  it('ignores placeholders in literals and comments', () => {
    expect(interpolateParams('SELECT \'?1\', "?2", `?3`, [?4] -- ?5\n, ?1', ['a'])).toBe(
      "SELECT '?1', \"?2\", `?3`, [?4] -- ?5\n, 'a'"
    );
  });

  it('escapes string literals and serializes primitives', () => {
    expect(interpolateParams('SELECT ?, ?, ?, ?', ["it's", null, true, 2.5])).toBe(
      "SELECT 'it''s', NULL, 1, 2.5"
    );
    expect(() => interpolateParams('SELECT ?', [Number.NaN])).toThrow('non-finite');
  });
});

describe('createWranglerD1', () => {
  it('allows read-only SELECT statements', () => {
    const db = createWranglerD1();
    expect(() => db.prepare("SELECT replace('a', 'a', 'b') FROM t")).not.toThrow();
    expect(() => db.prepare('WITH x AS (SELECT 1) SELECT * FROM x')).not.toThrow();
    expect(() => db.prepare('-- delete rows\nSELECT 1')).not.toThrow();
    expect(() => db.prepare("SELECT 'DELETE FROM t'")).not.toThrow();
  });

  it('rejects writes and multiple statements', () => {
    const db = createWranglerD1();
    for (const sql of [
      'INSERT INTO t VALUES (1)',
      'UPDATE t SET x = 1',
      'DELETE FROM t',
      'DROP TABLE t',
      'PRAGMA user_version = 1',
      'WITH x AS (SELECT 1) DELETE FROM t',
      'SELECT 1; DELETE FROM t',
    ]) {
      expect(() => db.prepare(sql), sql).toThrow(/Read-only/);
    }
  });

  it('rejects batch() because it cannot preserve D1 transaction semantics', async () => {
    const db = createWranglerD1();
    const statement = db.prepare('SELECT 1');
    await expect(db.batch([statement])).rejects.toThrow('batch()');
  });
});
