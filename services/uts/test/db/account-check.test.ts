import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  primaryAccountEmailCheck,
  primaryMailboxReservationCheck,
  replicaAccountCheck,
} from '../../src/account/check';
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

it('finds a blocked live mailbox on the primary and releases it after erasure', async () => {
  const subject = 'oauth/email-exists-test';
  const email = 'email-exists-test@example.com';
  await owner.query(
    `insert into uts.accounts (id, primary_email, status, blocked_at)
    values ($1,$2,'blocked',now())`,
    [subject, email]
  );
  const exists = primaryAccountEmailCheck(db.url('uts_app_a'), context);
  expect(await exists(email)).toBe(true);
  expect(await exists(`other-${email}`)).toBe(false);
  await owner.query('delete from uts.accounts where id = $1', [subject]);
  expect(await exists(email)).toBe(false);
});

it('detects an issuer reservation on either the mailbox or the subject before Web enrollment', async () => {
  const subject = 'oauth/pending-address-test';
  const email = 'pending-address-test@example.com';
  const reserved = primaryMailboxReservationCheck(db.url('uts_app_a'), context);
  expect(await reserved(subject, email)).toBe(false);
  await owner.query(
    'insert into uts.pending_mailbox_moves (subject, primary_email, source_version) values ($1,$2,1)',
    [subject, email]
  );
  expect(await reserved('oauth/other', email)).toBe(true);
  expect(await reserved(subject, 'current-address@example.com')).toBe(true);
  expect(await reserved('oauth/other', 'current-address@example.com')).toBe(false);
});

/**
 * The reader connections close in the background, so their server backends can outlive the client
 * sockets. A drop must wait for them: otherwise `DROP DATABASE ... WITH (FORCE)` fails with
 * SQLSTATE 42501 because the non-superuser test admin cannot terminate a reader login's backend.
 */
describe('the test database teardown', () => {
  it('drops a clone whose login backends have just closed their sockets', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const clone = await TestDatabase.create('empty');
      const readers = await Promise.all(
        Array.from({ length: 8 }, () => clone.connect('uts_reader_a'))
      );
      await Promise.all(readers.map(reader => reader.query('SELECT 1')));
      await Promise.all(readers.map(reader => reader.end()));
      await clone.drop();
    }
  });
});
