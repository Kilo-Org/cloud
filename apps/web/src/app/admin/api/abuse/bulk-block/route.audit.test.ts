import { NextRequest } from 'next/server';
import { eq, inArray, sql } from 'drizzle-orm';
import { admin_action_audit_logs, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
            metadata: { blockReason: 'fraud ring reported by [redacted-email]', batchSize: 2 },
          })
        )
      )
    );
  });

  it('records a failure row when the request is refused with a 400', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const alreadyBlocked = await insertTestUser({ blocked_reason: 'earlier block' });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      bulkBlockRequest({ kilo_user_emails_or_ids: [alreadyBlocked.id], block_reason: 'again' })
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

  it('reports committed blocks and lets the operator retry the remaining IDs', async () => {
    const admin = await insertTestUser({ is_admin: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const ids = Array.from({ length: 1001 }, () => crypto.randomUUID());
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
    let response: Response;
    try {
      // Fail after the second transaction writes the block fields, during revocation.
      await db.execute(sql`
        CREATE TRIGGER reject_second_block_batch BEFORE UPDATE ON device_sessions
        FOR EACH STATEMENT EXECUTE FUNCTION reject_second_block_batch()
      `);
      response = await submit(ids);
    } finally {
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
    const remainingIds = remaining.map(row => row.id);
    const { foundIds, ...result } = await response.json();
    expect(foundIds).toEqual(remainingIds);
    expect(result).toEqual({
      success: false,
      error:
        'Blocked 1000 of 1001 users. Bulk block was interrupted. Retry with the remaining IDs.',
      batchFailure: { code: 'batch_write_failed', committedCount: 1000 },
    });
    const successAudits = (await rowsOf(admin.id)).filter(row => row.outcome === 'success');
    expect(successAudits.map(row => row.target_id).sort()).toEqual(
      committed.map(row => row.id).sort()
    );

    const retry = await submit(foundIds);
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual({ success: true, updatedCount: 1 });
    const [retried] = await db
      .select({ id: kilocode_users.id, reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, remainingIds));
    expect(retried).toEqual({ id: remainingIds[0], reason });
  });

  it.each([false, true])('handles a lost commit result (read fails: %s)', async readFails => {
    const admin = await insertTestUser({ is_admin: true });
    const user = await insertTestUser();
    const reason = 'commit acknowledgement test';
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const commitTransaction = db.transaction.bind(db);
    const select = jest.spyOn(db, 'select');
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      await commitTransaction(run);
      if (readFails) {
        select.mockImplementationOnce(() => {
          throw new Error('synthetic reconciliation read failure');
        });
      }
      throw new Error('synthetic lost commit acknowledgement');
    });
    let response: Response;
    try {
      response = await POST(
        bulkBlockRequest({ kilo_user_emails_or_ids: [user.id], block_reason: reason })
      );
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
      select.mockRestore();
    }

    expect(
      await db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).toMatchObject({ blocked_reason: reason, blocked_by_kilo_user_id: admin.id });
    const successAudits = (await rowsOf(admin.id)).filter(row => row.outcome === 'success');
    if (readFails) {
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error:
          "Confirmed 0 of 1 blocks. The last batch's outcome is unknown. Re-check these accounts before retrying.",
        foundIds: [],
        batchFailure: { code: 'batch_outcome_unknown', committedCount: 0 },
      });
      expect(successAudits).toEqual([]);
    } else {
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true, updatedCount: 1 });
      expect(successAudits).toMatchObject([{ action: 'user.bulk_block', target_id: user.id }]);
    }
  });
});
