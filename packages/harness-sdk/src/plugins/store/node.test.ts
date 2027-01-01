import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { SqlDriver, SqlMethod, SqlValue } from './driver.js';
import { nodeDriver } from './node.js';

interface ClosableStatement {
  readonly all: StatementSync['all'];
  close?: () => void;
}

const trackClose = (statement: StatementSync, onClose: () => void): void => {
  const closable: ClosableStatement = statement;
  if (closable.close === undefined) {
    return;
  }
  const close = closable.close.bind(statement);
  closable.close = () => {
    onClose();
    close();
  };
};

/**
 * Tracks every SQL text handed to `DatabaseSync.prepare`, and every prepared
 * statement closed, so tests can assert structural preparation and release
 * counts instead of timing.
 */
const tracking = () => {
  const database = new DatabaseSync(':memory:');
  const counts = new Map<string, number>();
  let closed = 0;
  const prepare = database.prepare.bind(database);
  database.prepare = sql => {
    counts.set(sql, (counts.get(sql) ?? 0) + 1);
    const statement = prepare(sql);
    trackClose(statement, () => {
      closed += 1;
    });
    return statement;
  };
  const count = (sql: string): number => counts.get(sql) ?? 0;
  const closedCount = (): number => closed;
  return { database, count, closed: closedCount };
};

const forDriver =
  (driver: SqlDriver) =>
  async (
    sql: string,
    params: readonly SqlValue[] = [],
    method: SqlMethod = 'all'
  ): Promise<unknown[]> => {
    const result = await driver(sql, params, method);
    return result.rows;
  };

const open = async (schema: string) => {
  const { database, count, closed } = tracking();
  const driver = nodeDriver(database);
  await driver(schema, [], 'run');
  return { database, count, closed, driver };
};

it('reuses a prepared statement across run, all, get, and values calls', async () => {
  const { count, driver } = await open('CREATE TABLE probe (a INTEGER, b TEXT)');
  const query = forDriver(driver);
  await query('INSERT INTO probe VALUES (?, ?)', [1, 'one'], 'run');
  await query('INSERT INTO probe VALUES (?, ?)', [2, 'two'], 'run');
  expect(count('INSERT INTO probe VALUES (?, ?)')).toBe(1);

  expect([
    await query('SELECT b, a FROM probe ORDER BY a'),
    await query('SELECT b, a FROM probe ORDER BY a', [], 'values'),
    await query('SELECT b, a FROM probe ORDER BY a', [], 'get'),
  ]).toEqual([
    [
      ['one', 1],
      ['two', 2],
    ],
    [
      ['one', 1],
      ['two', 2],
    ],
    ['one', 1],
  ]);
  expect(count('SELECT b, a FROM probe ORDER BY a')).toBe(1);

  expect([
    await query('SELECT b, a FROM probe WHERE a = ?', [99], 'get'),
    await query('SELECT b, a FROM probe WHERE a = ?', [2], 'get'),
  ]).toEqual([[], ['two', 2]]);
  expect(count('SELECT b, a FROM probe WHERE a = ?')).toBe(1);
});

it('keeps at most sixty-four SQL texts and evicts the least recently used', async () => {
  const { closed, count, driver } = await open('CREATE TABLE probe (a INTEGER)');
  const query = forDriver(driver);
  const sql = (index: number) => `SELECT a FROM probe -- [${String(index)}]`;

  await Promise.all(Array.from({ length: 64 }, (_, index) => driver(sql(index), [], 'all')));
  expect(count(sql(0))).toBe(1);

  /* A hit makes the entry most recent, so the next new text evicts 1, not 0. */
  expect([
    await query(sql(0)),
    await query(sql(64)),
    count(sql(0)),
    count(sql(64)),
    closed(),
  ]).toEqual([[], [], 1, 1, 2]);

  expect([
    await query(sql(1)),
    await query(sql(2)),
    count(sql(1)),
    count(sql(2)),
    closed(),
  ]).toEqual([[], [], 2, 2, 4]);
});

it('drops and closes a statement that threw, then prepares a fresh one', async () => {
  const { closed, count, driver } = await open('CREATE TABLE probe (a INTEGER UNIQUE)');
  const query = forDriver(driver);
  const insert = 'INSERT INTO probe VALUES (?)';

  await Promise.all([query(insert, [1], 'run'), query(insert, [2], 'run')]);
  expect(count(insert)).toBe(1);
  expect(() => driver(insert, [1], 'run')).toThrow();
  expect([count(insert), closed()]).toEqual([1, 1]);

  await query(insert, [3], 'run');
  expect([count(insert), closed(), await query('SELECT a FROM probe ORDER BY a')]).toEqual([
    2,
    1,
    [[1], [2], [3]],
  ]);
});

it('closes cached statements on close without closing the caller database', async () => {
  const { closed, count, database, driver } = await open('CREATE TABLE probe (a INTEGER)');
  const query = forDriver(driver);
  const insert = 'INSERT INTO probe VALUES (?)';

  expect([await query(insert, [1], 'run'), count(insert)]).toEqual([[], 1]);
  await driver.close?.();
  expect([database.isOpen, closed()]).toEqual([true, 2]);

  await Promise.all([query(insert, [2], 'run'), query(insert, [3], 'run')]);
  expect([count(insert), closed()]).toEqual([3, 4]);

  const read = 'SELECT a FROM probe ORDER BY a';
  expect([await query(read), await query(read), count(read), closed()]).toEqual([
    [[1], [2], [3]],
    [[1], [2], [3]],
    2,
    6,
  ]);
});
