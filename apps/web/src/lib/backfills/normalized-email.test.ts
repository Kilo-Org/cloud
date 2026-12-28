/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import { eq } from 'drizzle-orm';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { softDeleteUser } from '@/lib/user';
import { BACKFILL_BATCHES_PER_REQUEST, BACKFILL_BATCH_SIZE } from './batch';
import {
  backfillNormalizedEmailBatch,
  countMissingNormalizedEmails,
  NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY,
} from './normalized-email';

const mockRedisStore = new Map<string, string>();
const mockRedisClient = {
  get: jest.fn(async (key: string): Promise<string | null> => mockRedisStore.get(key) ?? null),
  set: jest.fn(async (key: string, value: string, _options?: { ex?: number }): Promise<'OK'> => {
    mockRedisStore.set(key, value);
    return 'OK';
  }),
  del: jest.fn(async (key: string): Promise<number> => Number(mockRedisStore.delete(key))),
};

jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
jest.mock('./batch', () => ({ BACKFILL_BATCH_SIZE: 2, BACKFILL_BATCHES_PER_REQUEST: 2 }));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: async () => mockRedisClient,
}));

beforeEach(() => {
  mockRedisStore.clear();
});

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

it('canonicalizes stored normalized emails with a Unicode domain without changing their address', async () => {
  const user = await insertTestUser({
    google_user_email: 'current@xn--mnchen-3ya.example',
    normalized_email: 'Legacy.Identity+tag@MÜNCHEN.EXAMPLE',
  });

  expect(await countMissingNormalizedEmails()).toBe(1);
  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });
  expect((await selectUser(user.id)).normalized_email).toBe(
    'legacy.identity@xn--mnchen-3ya.example'
  );
  expect(await countMissingNormalizedEmails()).toBe(0);
});

it('ignores stored Unicode domains that canonicalization leaves unchanged', async () => {
  const delimiter = await insertTestUser({
    normalized_email: 'delimiter@münchen.example/path',
  });
  const control = await insertTestUser({
    normalized_email: 'control@münchen\u0007.example',
  });
  const parseFailure = await insertTestUser({
    normalized_email: 'parse-failure@münchen\u200c.example',
  });

  expect(await countMissingNormalizedEmails()).toBe(0);
  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({
    processed: 0,
    remaining: false,
  });
  expect((await selectUser(delimiter.id)).normalized_email).toBe('delimiter@münchen.example/path');
  expect((await selectUser(control.id)).normalized_email).toBe('control@münchen\u0007.example');
  expect((await selectUser(parseFailure.id)).normalized_email).toBe(
    'parse-failure@münchen\u200c.example'
  );
});

it('resumes past unchanged candidates across requests using the stored cursor', async () => {
  const unchangedCount = BACKFILL_BATCHES_PER_REQUEST * BACKFILL_BATCH_SIZE + 1;
  const unchangedRows = Array.from({ length: unchangedCount }, (_, index) =>
    defineTestUserInsert({
      id: `a-unchanged-${String(index).padStart(4, '0')}`,
      google_user_email: `unchanged-${index}@example.com`,
      normalized_email: `unchanged-${index}@münchen\u200c.example`,
    })
  );
  for (let offset = 0; offset < unchangedRows.length; offset += 500) {
    await db.insert(kilocode_users).values(unchangedRows.slice(offset, offset + 500));
  }
  const valid = await insertTestUser({
    id: 'z-valid',
    google_user_email: 'current@xn--mnchen-3ya.example',
    normalized_email: 'legacy@münchen.example',
  });

  expect(await countMissingNormalizedEmails()).toBe(1);
  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 0, remaining: true });
  expect(mockRedisStore.get(NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY)).toBe('a-unchanged-0003');
  expect((await selectUser(valid.id)).normalized_email).toBe('legacy@münchen.example');
  await expect(backfillNormalizedEmailBatch()).resolves.toEqual({ processed: 1, remaining: false });
  expect(mockRedisStore.has(NORMALIZED_EMAIL_DOMAIN_BACKFILL_CURSOR_KEY)).toBe(false);
  expect((await selectUser(valid.id)).normalized_email).toBe('legacy@xn--mnchen-3ya.example');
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
