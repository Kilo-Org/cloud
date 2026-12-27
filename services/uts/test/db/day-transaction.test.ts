import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestDatabase, withUtcDayTransaction } from './harness';

let db: TestDatabase;
let client: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  client = await db.connect('uts_app_a');
});

afterAll(() => db.drop());

it('rejects nested transaction control in the pinned-day transaction and allows savepoints', async () => {
  const forbidden = [
    'BEGIN;\n  SET LOCAL transaction_timeout = 0',
    'START TRANSACTION',
    'END',
    'ABORT',
    'COMMIT AND CHAIN',
    'ROLLBACK',
  ];
  let before = '';
  const result = await withUtcDayTransaction(client, async () => {
    for (const statement of forbidden) {
      await expect(client.query(statement)).rejects.toThrow(
        'withDayTransaction forbids nested transaction control'
      );
      await expect(client.query('SELECT 1')).resolves.toBeDefined();
    }
    await expect(client.query({ text: 'COMMIT' })).rejects.toThrow(
      'withDayTransaction forbids nested transaction control'
    );
    await expect(client.query('SELECT 1')).resolves.toBeDefined();
    await client.query('SAVEPOINT x');
    await client.query('ROLLBACK TO SAVEPOINT x');
    await client.query('RELEASE SAVEPOINT x');
    await expect(client.query('SELECT 1')).resolves.toBeDefined();
    const row = await client.query<{ txid: string }>('SELECT txid_current()::text AS txid');
    before = row.rows[0]?.txid ?? '';
    return 'committed';
  });
  expect(result).toBe('committed');
  const after = await client.query<{ txid: string }>('SELECT txid_current()::text AS txid');
  expect(after.rows[0]?.txid).not.toBe(before);
  await expect(client.query('SELECT 1')).resolves.toBeDefined();
});
