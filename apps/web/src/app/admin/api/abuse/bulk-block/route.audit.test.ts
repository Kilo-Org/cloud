import '@/tests/setup/mock-device-session-realtime';
import { NextRequest } from 'next/server';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { admin_action_audit_logs, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { blockUser } from '@/lib/user/block';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function bulkBlockRequest(body: unknown) {
  return new NextRequest('http://localhost:3000/admin/api/abuse/bulk-block', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function rowsOf(actorId: string) {
  return db
    .select()
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.actor_id, actorId));
}

describe('POST /admin/api/abuse/bulk-block audit rows', () => {
  it('records one row per blocked user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const first = await insertTestUser();
    const second = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      bulkBlockRequest({
        kilo_user_emails_or_ids: [first.id, second.google_user_email],
        block_reason: `fraud ring reported by ${first.google_user_email}`,
      })
    );

    expect(response.status).toBe(200);
    const rows = await rowsOf(admin.id);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining(
        [first, second].map(user =>
          expect.objectContaining({
            action: 'user.bulk_block',
            outcome: 'success',
            target_type: 'user',
            target_id: user.id,
            metadata: {
              blockReason: 'fraud ring reported by [redacted-email]',
              batchSize: 2,
            },
          })
        )
      )
    );
  });

  it('records a failure row when the request is refused with a 400', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const missingUserId = crypto.randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      bulkBlockRequest({ kilo_user_emails_or_ids: [missingUserId], block_reason: 'again' })
    );

    expect(response.status).toBe(400);
    expect(await rowsOf(admin.id)).toEqual([
      expect.objectContaining({
        action: 'user.bulk_block',
        outcome: 'failure',
        target_type: null,
        target_id: null,
        message: '/admin/api/abuse/bulk-block failed',
        metadata: { errorCode: '400' },
      }),
    ]);
  });

  it('records a failure row with 403 when a superadmin is targeted', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const superadmin = await insertTestUser({ is_admin: true, is_super_admin: true });
    const regular = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      bulkBlockRequest({
        kilo_user_emails_or_ids: [superadmin.id, regular.id],
        block_reason: 'attempted superadmin block',
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Cannot bulk-block superadmin accounts',
      foundIds: [regular.id],
      forbiddenSuperadmin: true,
    });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, superadmin.id) })
    ).toMatchObject({ blocked_reason: null, blocked_at: null });
    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, regular.id) })
    ).toMatchObject({ blocked_reason: null, blocked_at: null });
    expect(await rowsOf(admin.id)).toEqual([
      expect.objectContaining({
        action: 'user.bulk_block',
        outcome: 'failure',
        target_type: null,
        target_id: null,
        metadata: { errorCode: '403' },
      }),
    ]);
  });

  it('allows retry when another admin blocks a user between batches', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const otherAdmin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const ids = Array.from({ length: 1002 }, () => crypto.randomUUID());
    await db.insert(kilocode_users).values(
      ids.map(id => ({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Bulk Block Test',
        google_user_image_url: '',
        stripe_customer_id: `fixture-${id}`,
        api_token_pepper: 'initial-pepper',
      }))
    );
    const reason = 'bulk-partial-failure-test';
    const submit = (userIds: string[]) =>
      POST(bulkBlockRequest({ kilo_user_emails_or_ids: userIds, block_reason: reason }));

    await db.execute(sql`
      CREATE FUNCTION reject_second_block_batch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM kilocode_users WHERE blocked_reason = 'bulk-partial-failure-test') > 1000 THEN
          RAISE EXCEPTION 'fixture-only database detail';
        END IF;
        RETURN NULL;
      END;
      $$
    `);
    const commitTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      const result = await commitTransaction(run);
      const user = await db.query.kilocode_users.findFirst({
        where: and(inArray(kilocode_users.id, ids), isNull(kilocode_users.blocked_reason)),
      });
      if (!user) throw new Error('Expected a user in the next batch');
      await blockUser({
        kiloUserId: user.id,
        reason: 'other admin block',
        blockedByKiloUserId: otherAdmin.id,
      });
      return result;
    });
    let response: Response;
    try {
      // Fail after the second transaction writes the block fields, during revocation.
      await db.execute(sql`
        CREATE TRIGGER reject_second_block_batch BEFORE UPDATE ON device_sessions
        FOR EACH STATEMENT EXECUTE FUNCTION reject_second_block_batch()
      `);
      response = await submit(ids);
    } finally {
      transaction.mockRestore();
      await db.execute(sql`DROP TRIGGER IF EXISTS reject_second_block_batch ON device_sessions`);
      await db.execute(sql`DROP FUNCTION reject_second_block_batch()`);
    }

    expect(response.status).toBe(500);
    const rows = await db
      .select({
        id: kilocode_users.id,
        reason: kilocode_users.blocked_reason,
        at: kilocode_users.blocked_at,
        pepper: kilocode_users.api_token_pepper,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, ids));
    const committed = rows.filter(row => row.reason === reason);
    const remaining = rows.filter(row => row.reason === null);
    expect(committed).toHaveLength(1000);
    expect(remaining).toEqual([
      { id: expect.any(String), reason: null, at: null, pepper: 'initial-pepper' },
    ]);
    const { foundIds, ...result } = await response.json();
    expect([...foundIds].sort()).toEqual(
      rows
        .filter(row => row.reason !== reason)
        .map(row => row.id)
        .sort()
    );
    expect(result).toEqual({
      success: false,
      error:
        'Confirmed 1000 blocks. Already blocked: 0. Batch outcome unknown; re-check and resubmit the IDs shown.',
      batchFailure: {
        code: 'batch_outcome_unknown',
        committedCount: 1000,
        batchSize: 2,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
    });
    const audits = await rowsOf(admin.id);
    const successAudits = audits.filter(row => row.outcome === 'success');
    expect(successAudits.map(row => row.target_id).sort()).toEqual(
      committed.map(row => row.id).sort()
    );
    expect(audits.filter(row => row.outcome === 'failure')).toMatchObject([
      {
        target_id: null,
        metadata: { blockReason: reason, batchSize: 2, errorCode: 'batch_outcome_unknown' },
      },
    ]);

    const retry = await submit(foundIds);
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual({
      success: true,
      updatedCount: 1,
      alreadyBlockedCount: 1,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    const concurrent = rows.find(row => row.reason === 'other admin block');
    if (!concurrent) throw new Error('Expected the concurrent block');
    const afterRetry = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, concurrent.id),
    });
    expect(afterRetry).toMatchObject({
      blocked_reason: concurrent.reason,
      blocked_at: concurrent.at,
      blocked_by_kilo_user_id: otherAdmin.id,
      api_token_pepper: concurrent.pepper,
    });
    expect((await rowsOf(admin.id)).filter(row => row.outcome === 'success')).toHaveLength(1001);
  });

  it('reports a lost acknowledgement without claiming per-user success', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const reason = 'commit acknowledgement test';
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const commitTransaction = db.transaction.bind(db);
    const select = jest.spyOn(db, 'select');
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      await commitTransaction(run);
      throw new Error('synthetic lost commit acknowledgement');
    });
    let response: Response;
    try {
      response = await POST(
        bulkBlockRequest({ kilo_user_emails_or_ids: [user.id], block_reason: reason })
      );
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
      select.mockRestore();
    }

    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).toMatchObject({ blocked_reason: reason, blocked_by_kilo_user_id: admin.id });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error:
        'Confirmed 0 blocks. Already blocked: 0. Batch outcome unknown; re-check and resubmit the IDs shown.',
      foundIds: [user.id],
      batchFailure: {
        code: 'batch_outcome_unknown',
        committedCount: 0,
        batchSize: 1,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      },
    });
    expect(await rowsOf(admin.id)).toMatchObject([
      {
        outcome: 'failure',
        target_id: null,
        metadata: { blockReason: reason, batchSize: 1, errorCode: 'batch_outcome_unknown' },
      },
    ]);
    const retry = await POST(
      bulkBlockRequest({ kilo_user_emails_or_ids: [user.id], block_reason: reason })
    );
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual({
      success: true,
      updatedCount: 0,
      alreadyBlockedCount: 1,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
  });
});
