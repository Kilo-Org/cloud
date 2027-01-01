import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { nodeDriver } from './node.js';

/**
 * Tracks every SQL text handed to `DatabaseSync.prepare`, so tests can assert
 * structural preparation counts instead of timing.
 */
const tracking = () => {
  const database = new DatabaseSync(':memory:');
  const counts = new Map<string, number>();
  const prepare = database.prepare.bind(database);
  database.prepare = sql => {
    counts.set(sql, (counts.get(sql) ?? 0) + 1);
    return prepare(sql);
  };
  const count = (sql: string): number => counts.get(sql) ?? 0;
  return { database, count };
};

it('reuses a prepared statement across run, all, get, and values calls', async () => {
  const { database, count } = tracking();
  const driver = nodeDriver(database);
  const create = 'CREATE TABLE probe (a INTEGER, b TEXT)';
  const insert = 'INSERT INTO probe VALUES (?, ?)';
  const select = 'SELECT b, a FROM probe ORDER BY a';
  const missing = 'SELECT b, a FROM probe WHERE a = ?';

  expect((await driver(create, [], 'run')).rows).toEqual([]);
  expect((await driver(insert, [1, 'one'], 'run')).rows).toEqual([]);
  expect((await driver(insert, [2, 'two'], 'run')).rows).toEqual([]);
  expect(count(insert)).toBe(1);

  expect((await driver(select, [], 'all')).rows).toEqual([
    ['one', 1],
    ['two', 2],
  ]);
  expect((await driver(select, [], 'values')).rows).toEqual([
    ['one', 1],
    ['two', 2],
  ]);
  expect((await driver(select, [], 'get')).rows).toEqual(['one', 1]);
  expect(count(select)).toBe(1);

  expect((await driver(missing, [99], 'get')).rows).toEqual([]);
  expect((await driver(missing, [2], 'get')).rows).toEqual(['two', 2]);
  expect(count(missing)).toBe(1);
});

it('keeps at most sixty-four SQL texts and evicts the least recently used', async () => {
  const { database, count } = tracking();
  const driver = nodeDriver(database);
  await driver('CREATE TABLE probe (a INTEGER)', [], 'run');
  const sql = (index: number) => `SELECT a FROM probe -- [${String(index)}]`;

  for (let index = 0; index < 64; index += 1) {
    await driver(sql(index), [], 'all');
  }
  expect(count(sql(0))).toBe(1);

  /* A hit makes the entry most recent, so the next new text evicts 1, not 0. */
  await driver(sql(0), [], 'all');
  expect(count(sql(0))).toBe(1);
  await driver(sql(64), [], 'all');
  expect(count(sql(64))).toBe(1);
  await driver(sql(0), [], 'all');
  expect(count(sql(0))).toBe(1);

  await driver(sql(1), [], 'all');
  expect(count(sql(1))).toBe(2);
  await driver(sql(2), [], 'all');
  expect(count(sql(2))).toBe(2);
});

it('drops a statement that threw and prepares a fresh one for the next call', async () => {
  const { database, count } = tracking();
  const driver = nodeDriver(database);
  await driver('CREATE TABLE probe (a INTEGER UNIQUE)', [], 'run');
  const insert = 'INSERT INTO probe VALUES (?)';

  await driver(insert, [1], 'run');
  await driver(insert, [2], 'run');
  expect(count(insert)).toBe(1);

  expect(() => driver(insert, [1], 'run')).toThrow();
  expect(count(insert)).toBe(1);

  await driver(insert, [3], 'run');
  expect(count(insert)).toBe(2);
  expect((await driver('SELECT a FROM probe ORDER BY a', [], 'all')).rows).toEqual([[1], [2], [3]]);
});

it('clears cached statements on close without closing the caller database', async () => {
  const { database, count } = tracking();
  const driver = nodeDriver(database);
  await driver('CREATE TABLE probe (a INTEGER)', [], 'run');
  const insert = 'INSERT INTO probe VALUES (?)';
  await driver(insert, [1], 'run');
  expect(count(insert)).toBe(1);

  await driver.close?.();
  expect(database.isOpen).toBe(true);

  await driver(insert, [2], 'run');
  await driver(insert, [3], 'run');
  expect(count(insert)).toBe(3);

  const read = 'SELECT a FROM probe ORDER BY a';
  const first = await driver(read, [], 'all');
  const second = await driver(read, [], 'all');
  expect(count(read)).toBe(2);
  expect(first.rows).toEqual([[1], [2], [3]]);
  expect(second.rows).toEqual(first.rows);
});
