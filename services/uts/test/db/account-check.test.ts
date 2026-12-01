import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { replicaAccountCheck } from '../../src/account/check';
import { IdentityStoreError } from '../../src/db/client';
import { TestDatabase, insertAccount } from './harness';

/**
 * `POST /internal/accounts/check`'s read (src/account/check.ts) on the reader login: a primary-key
 * probe of `uts_read.accounts` that answers exactly one account id, and a failure (never `false`)
 * when the replica does not answer.
 */

let db: TestDatabase;
let owner: pg.Client;
const waited: Promise<unknown>[] = [];
const context = {
  waitUntil: (promise: Promise<unknown>) => {
    waited.push(promise);
  },
};

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  // Enough rows and statistics that the planner probes the primary key rather than scanning.
  await owner.query(
    `INSERT INTO uts.accounts (id, primary_email)
     SELECT 'oauth/seed-' || n, 'seed' || n || '@example.com' FROM generate_series(1, 2000) AS n`
  );
  await owner.query('ANALYZE uts.accounts');
});
afterAll(async () => {
  await Promise.allSettled(waited);
  await db.drop();
});

describe('the account check on the read replica', () => {
  it('answers whether exactly the given id exists, and no other id', async () => {
    const account = await insertAccount(owner);
    const check = replicaAccountCheck(db.url('uts_reader_a'), context);
    expect(await check(account)).toBe(true);
    expect(await check(`${account}-other`)).toBe(false);
    expect(await check(account.toUpperCase())).toBe(false);
  });

  it('probes the account primary key rather than scanning the view', async () => {
    await owner.query(
      `PREPARE account_check_probe(text) AS
       SELECT EXISTS (SELECT 1 FROM uts_read.accounts AS account WHERE account.id = $1)`
    );
    const plan = await owner.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN EXECUTE account_check_probe('oauth/test')`
    );
    const text = plan.rows.map(row => row['QUERY PLAN']).join('\n');
    expect(text).toMatch(/Index (Only )?Scan using accounts_pkey/);
    expect(text).not.toMatch(/Seq Scan/);
  });

  it('fails closed when the replica does not answer, rather than answering false', async () => {
    const check = replicaAccountCheck('postgres://uts_reader_a:unused@127.0.0.1:1/uts', context);
    await expect(check('oauth/test')).rejects.toBeInstanceOf(IdentityStoreError);
  });
});
