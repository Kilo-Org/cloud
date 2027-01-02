/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { softDeleteUser } from '@/lib/user';
import { backfillNormalizedEmailBatch, countMissingNormalizedEmails } from './normalized-email';

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));

afterEach(async () => {
  jest.restoreAllMocks();
  await db.delete(kilocode_users);
});

async function selectUser(id: string) {
  const [row] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, id));
  return row;
}

it('fills missing normalized emails', async () => {
  const user = await insertTestUser({
    google_user_email: 'Some.One+tag@Example.com',
    normalized_email: null,
  });
  expect(await countMissingNormalizedEmails()).toBe(1);

  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });

  expect((await selectUser(user.id)).normalized_email).toBe('some.one@example.com');
  expect(await countMissingNormalizedEmails()).toBe(0);
});

it('skips deleted and deleting accounts but still normalizes other blocked users', async () => {
  const deleted = await insertTestUser({ normalized_email: 'deleted@example.com' });
  await softDeleteUser(deleted.id);
  const deleting = await insertTestUser({
    normalized_email: null,
    blocked_reason: createDeletionInProgressBlockedReason(),
  });
  const blocked = await insertTestUser({
    google_user_email: 'Blocked+tag@example.com',
    normalized_email: null,
    blocked_reason: 'domainblocked',
  });

  expect(await countMissingNormalizedEmails()).toBe(1);
  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });
  expect((await selectUser(deleted.id)).normalized_email).toBeNull();
  expect((await selectUser(deleting.id)).normalized_email).toBeNull();
  expect((await selectUser(blocked.id)).normalized_email).toBe('blocked@example.com');
  expect(await countMissingNormalizedEmails()).toBe(0);
});

it('canonicalizes a stored Unicode domain to its ASCII A-label', async () => {
  const user = await insertTestUser({
    google_user_email: 'User@MÜNCHEN.example.test',
    normalized_email: 'user@münchen.example.test',
  });
  expect(await countMissingNormalizedEmails()).toBe(1);

  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });

  expect((await selectUser(user.id)).normalized_email).toBe('user@xn--mnchen-3ya.example.test');
  expect(await countMissingNormalizedEmails()).toBe(0);
});

it('terminates when a dotted non-ASCII domain cannot be canonicalized', async () => {
  const stuck = await insertTestUser({
    google_user_email: 'Stuck@bad_domain.测试',
    normalized_email: 'stuck@bad_domain.测试',
  });
  const canonical = await insertTestUser({
    google_user_email: 'User@MÜNCHEN.example.test',
    normalized_email: 'user@münchen.example.test',
  });
  expect(await countMissingNormalizedEmails()).toBe(1);

  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });

  expect((await selectUser(stuck.id)).normalized_email).toBe('stuck@bad_domain.测试');
  expect((await selectUser(canonical.id)).normalized_email).toBe(
    'user@xn--mnchen-3ya.example.test'
  );
  expect(await countMissingNormalizedEmails()).toBe(0);
});

it('does not write the old email onto a row soft-deleted after the select', async () => {
  const user = await insertTestUser({
    google_user_email: 'someone@example.com',
    normalized_email: null,
  });
  const execute = db.execute.bind(db);
  jest.spyOn(db, 'execute').mockImplementationOnce((async (
    query: Parameters<typeof execute>[0]
  ) => {
    await softDeleteUser(user.id);
    return execute(query);
  }) as unknown as typeof db.execute);

  await backfillNormalizedEmailBatch();

  const row = await selectUser(user.id);
  expect(row.google_user_email).not.toBe('someone@example.com');
  expect(row.normalized_email).toBeNull();
});
