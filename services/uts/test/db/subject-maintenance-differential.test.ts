import { expect, it } from 'vitest';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import { recordOperation, repeatedOperation } from '../../src/subjects/operation-receipts';
import { TestDatabase } from './harness';

const expired = '11111111-1111-4111-8111-111111111111';
const live = '22222222-2222-4222-8222-222222222222';
const feed = {
  kind: 'pat',
  id: 'item',
  revokedBefore: null,
  revokedAt: 10,
  expiresAt: 20,
} as const;
const storedFeed = {
  kind: 'pat',
  id: 'item',
  revoked_before: null,
  revoked_at: 10,
  expires_at: 20,
};

async function capture(arm: 'old' | 'new') {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const login = await db.connect('uts_app_a');
    await owner.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, created_at, expires_at)
       VALUES ($1, 'revoke', 'fixture', 1, now() - interval '8 days', now() - interval '1 day')`,
      [expired]
    );
    if (arm === 'old') {
      await owner.query(`SELECT uts.record_operation($1, 'revoke', 'fixture', 2, $2::jsonb)`, [
        live,
        JSON.stringify([storedFeed]),
      ]);
    } else {
      const store = new IdentityStore(login);
      await store.transaction(tx => recordOperation(tx, live, 'revoke', 'fixture', 2, [feed]));
      await expect(
        store.drizzle(tx => repeatedOperation(tx, live, 'revoke', 'fixture', 2))
      ).resolves.toEqual([feed]);
      await expect(
        store.drizzle(tx => repeatedOperation(tx, live, 'revoke', 'other', 2))
      ).rejects.toMatchObject({
        sqlState: '22023',
      });
    }
    await owner.query(
      `INSERT INTO uts.unconfirmed_mailbox_receipts (operation_id, subject, effect_digest, outcome, expires_at)
       VALUES ($1, 'fixture', sha256(convert_to($1::uuid::text, 'UTF8')), 'applied', now() - interval '1 day'),
              ($2, 'fixture', sha256(convert_to($2::uuid::text, 'UTF8')), 'applied', now() + interval '1 day')`,
      [expired, live]
    );
    const deleted =
      arm === 'old'
        ? (await login.query('SELECT * FROM uts.maintain_subject_operation_rows()')).rows
        : await maintainRows(new IdentityStore(login), 'subject_operation_rows');
    const blockedOperations = await login.query('DELETE FROM uts.subject_operations');
    const blockedMailboxes = await login.query('DELETE FROM uts.unconfirmed_mailbox_receipts');
    const operations = await owner.query(
      'SELECT operation_id, source_version::text, feed_entries FROM uts.subject_operations'
    );
    const mailboxes = await owner.query(
      'SELECT operation_id, outcome FROM uts.unconfirmed_mailbox_receipts'
    );
    return {
      deleted,
      blockedDeletes: [blockedOperations.rowCount, blockedMailboxes.rowCount],
      operations: operations.rows,
      mailboxes: mailboxes.rows,
    };
  } finally {
    await db.drop();
  }
}

it('preserves both live receipt types while deleting the expired set', async () => {
  const base = await capture('old');
  expect(base).toEqual({
    deleted: [
      { kind: 'subject_operations', deleted: 1 },
      { kind: 'unconfirmed_mailbox_receipts', deleted: 1 },
    ],
    blockedDeletes: [0, 0],
    operations: [{ operation_id: live, source_version: '2', feed_entries: [storedFeed] }],
    mailboxes: [{ operation_id: live, outcome: 'applied' }],
  });
  expect(await capture('old')).toEqual(base);
  expect(await capture('new')).toEqual(base);
});
