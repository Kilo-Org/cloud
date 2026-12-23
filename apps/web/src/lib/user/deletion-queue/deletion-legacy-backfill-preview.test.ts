import { eq } from 'drizzle-orm';
import {
  kilocode_users,
  kiloclaw_subscriptions,
  user_deletion_requests,
  type User,
} from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
} from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { hmacDeletionEmail } from '@/lib/user/deletion-queue/deletion-hmac';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';
import {
  enqueueHistoricalUserDeletion,
  previewHistoricalUserDeletions,
} from '@/lib/user/deletion-queue/deletion-legacy-backfill';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const hmacKey = Buffer.alloc(32, 11).toString('base64');

function historicalUser(id = `oauth/GitHub/Preview+${crypto.randomUUID()}`) {
  return insertTestUser({
    id,
    google_user_email: `deleted+${id}@deleted.invalid`,
    blocked_reason: 'soft-deleted at 2026-08-26T00:00:00.000Z',
  });
}

describe('previewHistoricalUserDeletions', () => {
  let admin: User;

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.USER_DELETION_AUDIT_HMAC_KEY = hmacKey;
    await cleanupDbForTest();
    admin = await insertTestUser({ is_admin: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('batches read-only outcomes in input order with zero transactions and at most six selects', async () => {
    const eligible = await historicalUser();
    const regular = await insertTestUser({
      google_user_email: `regular-${crypto.randomUUID()}@example.com`,
    });
    const bot = await historicalUser();
    await db.update(kilocode_users).set({ is_bot: true }).where(eq(kilocode_users.id, bot.id));
    const invalidTimestamp = await historicalUser();
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'soft-deleted at invalid' })
      .where(eq(kilocode_users.id, invalidTimestamp.id));

    const existingUser = await historicalUser();
    const enqueued = await enqueueHistoricalUserDeletion({
      userId: existingUser.id,
      adminUserId: admin.id,
      execute: true,
    });
    if (enqueued.status !== 'enqueued') throw new Error('expected enqueued historical user');
    await db
      .update(user_deletion_requests)
      .set({
        status: UserDeletionRequestStatus.Completed,
        completed_at: new Date().toISOString(),
        target_email: null,
      })
      .where(eq(user_deletion_requests.id, enqueued.requestId));

    const activeUser = await historicalUser();
    const [activeRequest] = await db
      .insert(user_deletion_requests)
      .values({
        user_id: activeUser.id,
        status: UserDeletionRequestStatus.InProgress,
        target_email: `in-progress-${crypto.randomUUID()}@example.com`,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      })
      .returning({ id: user_deletion_requests.id });
    if (!activeRequest) throw new Error('expected active request');

    const emailKeyedUser = await historicalUser();
    const emailKeyedHmac = await hmacDeletionEmail(
      normalizeDeletionEmail(`deleted+${emailKeyedUser.id}@deleted.invalid`),
      Buffer.from(hmacKey, 'base64')
    );
    const [emailKeyedRequest] = await db
      .insert(user_deletion_requests)
      .values({
        user_id: null,
        status: UserDeletionRequestStatus.InProgress,
        target_email: `email-keyed-${crypto.randomUUID()}@example.com`,
        target_email_hmac: emailKeyedHmac,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
      })
      .returning({ id: user_deletion_requests.id });
    if (!emailKeyedRequest) throw new Error('expected email-keyed active request');

    const subscriptionUser = await historicalUser();
    await db.insert(kiloclaw_subscriptions).values({
      user_id: subscriptionUser.id,
      plan: 'standard',
      status: 'active',
      cancel_at_period_end: true,
    });

    const missingId = `missing-${crypto.randomUUID()}`;
    const userIds = [
      missingId,
      eligible.id,
      bot.id,
      invalidTimestamp.id,
      existingUser.id,
      activeUser.id,
      emailKeyedUser.id,
      subscriptionUser.id,
      regular.id,
      ...Array.from({ length: 91 }, (_, index) => `${missingId}-${index}`),
    ];
    const requestsBefore = await db
      .select()
      .from(user_deletion_requests)
      .orderBy(user_deletion_requests.id);

    const secretReads = jest.fn(async () => hmacKey);
    installServerSecretRead(secretReads);
    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    const results = await previewHistoricalUserDeletions({
      userIds,
      adminUserId: admin.id,
    });

    expect(secretReads).toHaveBeenCalledTimes(1);
    expect(transactionSpy).not.toHaveBeenCalled();
    expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(6);
    expect(results).toEqual([
      { status: 'refused', code: 'user_not_found' },
      { status: 'eligible' },
      { status: 'refused', code: 'protected_bot' },
      { status: 'refused', code: 'invalid_deletion_timestamp' },
      {
        status: 'existing',
        requestId: enqueued.requestId,
        requestStatus: UserDeletionRequestStatus.Completed,
      },
      {
        status: 'refused',
        code: 'active_deletion_request',
        requestId: activeRequest.id,
      },
      {
        status: 'refused',
        code: 'active_deletion_request',
        requestId: emailKeyedRequest.id,
      },
      { status: 'refused', code: 'live_subscription' },
      { status: 'refused', code: 'not_canonical_soft_deleted_user' },
      ...Array.from({ length: 91 }, () => ({
        status: 'refused' as const,
        code: 'user_not_found',
      })),
    ]);
    const requestsAfter = await db
      .select()
      .from(user_deletion_requests)
      .orderBy(user_deletion_requests.id);
    expect(requestsAfter).toEqual(requestsBefore);
  });

  it('refuses every ID when the administrator is inactive without running transactions', async () => {
    const user = await historicalUser();
    const secretReads = jest.fn(async () => hmacKey);
    installServerSecretRead(secretReads);
    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    const results = await previewHistoricalUserDeletions({
      userIds: [user.id, `missing-${crypto.randomUUID()}`],
      adminUserId: `missing-admin-${crypto.randomUUID()}`,
    });

    expect(results).toEqual([
      { status: 'refused', code: 'active_admin_required' },
      { status: 'refused', code: 'active_admin_required' },
    ]);
    expect(secretReads).toHaveBeenCalledTimes(1);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(transactionSpy).not.toHaveBeenCalled();
  });
});
